// Accès à l'API de la factory et flux temps réel (SSE).

export class ApiError extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

/** Route absente du serveur (usine lancée avant cette version de l'interface). */
export const isMissingRoute = (e) => e instanceof ApiError && e.status === 404 && (e.message === "Erreur 404" || /route/i.test(e.message));
export const RESTART_HINT = "disponible après le redémarrage de la factory";

export async function req(method, path, body) {
  const opts = { method, headers: {} };
  if (body === undefined && method !== "GET") body = {}; // l'API exige du JSON sur toute écriture
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new ApiError("Serveur injoignable");
  }
  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("json") ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) throw new ApiError((data && data.error) || `Erreur ${res.status}`, res.status);
  return data;
}

const enc = encodeURIComponent;

export const baseApi = {
  config: () => req("GET", "/api/config"),
  state: () => req("GET", "/api/state"),
  ticket: (id) => req("GET", `/api/tickets/${enc(id)}`),
  createTicket: (body) => req("POST", "/api/tickets", body),
  patchTicket: (id, body) => req("PATCH", `/api/tickets/${enc(id)}`, body),
  comment: (id, text, images = []) => req("POST", `/api/tickets/${enc(id)}/comment`, images.length ? { text, images } : { text }),
  action: (id, action, note, images = []) => req("POST", `/api/tickets/${enc(id)}/action`, {
    action,
    ...(note ? { note } : {}),
    ...(images.length ? { images } : {}),
  }),
  diff: (runId) => req("GET", `/api/runs/${enc(runId)}/diff`),
};
export const fileUrl = (path) => `/api/files?path=${enc(path)}`;
/* ---------- Magasin global ---------- */

export const store = {
  config: null,
  state: null,
  /** Phase du projet ouvert (null sans projet). */
  get phase() { return this.state?.project?.phase ?? null; },
  connected: false,
  listeners: new Set(),
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  emit(kind, payload) { for (const fn of this.listeners) { try { fn(kind, payload); } catch (e) { console.error(e); } } },
  /** Remplace un ticket localement (réponse d'un PATCH) en attendant le prochain `state`. */
  putTicket(t) {
    if (!this.state) return;
    const i = this.state.tickets.findIndex((x) => x.id === t.id);
    if (i >= 0) this.state.tickets[i] = t; else this.state.tickets.push(t);
    this.emit("state");
  },
  /** Remplace la vue de conception localement (réponse d'un POST) en attendant le prochain `state`. */
  putConception(view) {
    if (!this.state || !view) return;
    this.state.conception = view;
    if (this.state.project) this.state.project.phase = view.phase;
    if (this.config && Array.isArray(view.jalons)) this.config.milestones = view.jalons;
    this.emit("state");
  },
};

const evKey = (e) => `${e.at}|${e.kind}|${e.ticketId}|${e.message}`;

export function connectStream() {
  let retry = 1000;
  const open = () => {
    const es = new EventSource("/api/stream");
    es.onopen = () => { retry = 1000; store.connected = true; store.emit("conn"); };
    es.addEventListener("state", (e) => {
      store.state = JSON.parse(e.data);
      if (store.config && Array.isArray(store.state?.conception?.jalons)) store.config.milestones = store.state.conception.jalons;
      store.connected = true;
      store.emit("state");
    });
    es.addEventListener("timeline", (e) => {
      const ev = JSON.parse(e.data);
      const tl = store.state?.timeline;
      if (!tl) return;
      const k = evKey(ev);
      if (tl.slice(-30).some((x) => evKey(x) === k)) return;
      tl.push(ev);
      if (tl.length > 200) tl.splice(0, tl.length - 200);
      store.emit("timeline", ev);
    });
    es.onerror = () => {
      es.close();
      store.connected = false;
      store.emit("conn");
      setTimeout(open, retry);
      retry = Math.min(retry * 2, 15000);
    };
  };
  open();
}

/** Flux d'une conversation ; renvoie la fonction de fermeture. */
export function openConversationStream(cid, onView, onConn) {
  let es = null, closed = false, retry = 1000;
  const open = () => {
    if (closed) return;
    es = new EventSource(`/api/conversations/${enc(cid)}/stream`);
    es.onopen = () => { retry = 1000; onConn?.(true); };
    es.addEventListener("view", (e) => onView(JSON.parse(e.data)));
    es.onerror = () => {
      es.close();
      onConn?.(false);
      if (!closed) setTimeout(open, retry);
      retry = Math.min(retry * 2, 15000);
    };
  };
  open();
  return () => { closed = true; es?.close(); };
}
