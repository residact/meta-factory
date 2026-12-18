import { baseApi, req, fileUrl, ApiError } from "./client.js";
export * from "./client.js";

const enc = encodeURIComponent;
export const api = {
  ...baseApi,
  conversation: (cid) => req("GET", `/api/conversations/${enc(cid)}`),
  research: () => req("GET", "/api/research"),
  decide: (id, accept) => req("POST", "/api/research/" + enc(id), { accept }),
  doctor: () => req("GET", "/api/doctor"),
  doctorMessage: (text) => req("POST", "/api/doctor/message", { text }),
  pilotMessage: (text, images = []) => req("POST", "/api/pilot/message", images.length ? { text, images } : { text }),
  pilotReset: () => req("POST", "/api/pilot/reset", {}),
  factory: (action) => req("POST", `/api/factory/${enc(action)}`),
  setParallel: (parallel) => req("PUT", "/api/factory/parallel", { parallel }),
  /** Snapshots git (tags snap/*) et rollback du projet + tickets. */
  snapshots: () => req("GET", "/api/snapshots"),
  createSnapshot: (name, note) => req("POST", "/api/snapshots", note ? { name, note } : { name }),
  rollbackSnapshot: (tag) => req("POST", "/api/snapshots/rollback", { tag }),
  deleteSnapshot: (tag) => req("DELETE", `/api/snapshots?tag=${enc(tag)}`),
  projects: () => req("GET", "/api/projects"),
  createProject: (body) => req("POST", "/api/projects", body),
  openProject: (slug) => req("POST", `/api/projects/${enc(slug)}/open`),
  conception: () => req("GET", "/api/conception"),
  conceptionAnswers: (answers) => req("POST", "/api/conception/answers", { answers }),
  conceptionAssets: (decisions) => req("POST", "/api/conception/assets", { decisions }),
  conceptionMessage: (text, images = []) => req("POST", "/api/conception/message", images.length ? { text, images } : { text }),
  updateDesign: (project, cycle, changes) => req("PATCH", "/api/conception/design", {project, cycle, changes}),
  approveConception: (note, revision) => req("POST", "/api/conception/approve", {note,revision}),
  rejectConception: (note) => req("POST", "/api/conception/reject", { note }),
  /** Ouvre un nouveau cycle de conception (seulement en production). */
  continueConception: (intent) => req("POST", "/api/conception/continue", { intent }),
  /** Insère un nouveau jalon juste après un jalon donné (ou après le jalon en cours). */
  insertMilestone: (payload) => req("POST", "/api/conception/milestones", payload),
  /** Personnel : modèles, réflexion, limites. PUT n'envoie que ce qui change. */
  staff: () => req("GET", "/api/staff"),
  putStaff: (patch) => req("PUT", "/api/staff", patch),
  genererFicheJalon: (id) => req("POST", `/api/milestones/${encodeURIComponent(id)}/fiche`),
  validerJalon: (id, note) => req("POST", `/api/milestones/${encodeURIComponent(id)}/valider`, note ? { note } : {}),
  telegram: () => req("GET", "/api/telegram"),
  putTelegram: (patch) => req("PUT", "/api/telegram", patch),
  telegramPair: () => req("POST", "/api/telegram/pair", {}),
  telegramUnlink: () => req("POST", "/api/telegram/unlink", {}),
  telegramTest: () => req("POST", "/api/telegram/test", {}),
  /** Mesures : inférence (par rôle, par jour), runs, phases, types, contrôles. */
  metrics: () => req("GET", "/api/metrics"),
  /** Envoie un fichier brut (corps = le fichier) ; renvoie { path } relatif au dépôt du projet. */
  /** kind : « asset » (fichier du projet, commité) ou « piece » (pièce jointe de retour, hors git). */
  upload: async (file, kind = "asset", project = "") => {
    let res;
    try {
      res = await fetch(`/api/conception/upload?name=${enc(file.name)}&kind=${kind}&project=${enc(project)}`, {
        method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file,
      });
    } catch {
      throw new ApiError("Serveur injoignable");
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError((data && data.error) || `Erreur ${res.status}`, res.status);
    return data;
  },
  /** Texte d'un fichier du projet (Markdown d'une section…). */
  fileText: async (path) => {
    let res;
    try { res = await fetch(fileUrl(path)); } catch { throw new ApiError("Serveur injoignable"); }
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new ApiError((data && data.error) || `Erreur ${res.status}`, res.status);
    }
    return res.text();
  },
};
