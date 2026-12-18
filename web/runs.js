// Rendu des passages dans la factory (runs) : phases, contrôles, périmètre, relectures, captures, diff, agents, historique.
import { baseApi as api } from "./client.js";
import { h, clear, fill, det, empty, thumbs, fmtDur, fmtDateTime, fmtTime, fmtTokens, phaseBar, PHASE_LABELS, RUN_STATUS } from "./ui.js";

const fileUrl = (p) => `/api/files?path=${encodeURIComponent(p)}`;
const convLink = (cid, label) => cid != null ? h("a.link", { href: `#/conversation/${cid}` }, label) : h("span.muted", `${label} (pas encore)`);

export const sortRuns = (runs) => [...runs].sort((a, b) => b.attempt - a.attempt || b.startedAt - a.startedAt);

export function runStatusBadge(r) {
  if (r.status === "running" && r.paused) return h("span.badge.paused", { title: "Suspendu par la pause de la factory : reprendra à sa phase" }, "en pause");
  return h("span.badge.run-" + r.status, RUN_STATUS[r.status] || r.status);
}

export function renderRuns(runs, openKeys) {
  if (!runs.length) return empty("Ce ticket n'est pas encore passé dans la factory.");
  return h("div.runs", sortRuns(runs).map((r) => runCard(r, openKeys)));
}

function runCard(r, openKeys) {
  const running = r.status === "running";
  return h("section.run-card.run-" + r.status,
    h("div.run-head",
      h("strong", `Tentative ${r.attempt}`),
      runStatusBadge(r),
      h("span.muted", PHASE_LABELS[r.phase] || r.phase),
      h("span.spacer"),
      h("span.muted", fmtDateTime(r.startedAt), " · "),
      running ? h("span.mono", { dataset: { since: r.startedAt } }, fmtDur(Date.now() - r.startedAt))
        : h("span.mono", fmtDur((r.endedAt ?? Date.now()) - r.startedAt))),
    phaseBar(r, true),
    h("div.run-meta",
      h("span.mono", r.branch),
      h("span", `${r.worker.model} · réflexion ${r.worker.thinking}`),
      h("span", `jetons ${fmtTokens(r.tokens.input)} entrée / ${fmtTokens(r.tokens.output)} sortie`),
      convLink(r.worker.conversationId, "Conversation de l'ouvrier")),
    r.error ? h("div.error-box", h("strong", "Échec : "), r.error) : null,
    gatesBlock(r, openKeys),
    scopeBlock(r),
    reviewsBlock(r, openKeys),
    r.captures?.length ? h("div.block", h("h4", `Captures (${r.captures.length})`), thumbs(r.captures)) : null,
  );
}

function gatesBlock(r, openKeys) {
  if (!r.gates.length) return null;
  const total = r.gates.reduce((s, g) => s + g.durationMs, 0);
  return h("div.block",
    h("h4", "Contrôles ", h("span.muted", `${r.gates.filter((g) => g.ok).length}/${r.gates.length} · ${fmtDur(total)}`)),
    h("div.gates", r.gates.map((g) => det(`${r.id}:gate:${g.name}`, openKeys,
      [h("span.mark." + (g.ok ? "ok" : "ko"), g.ok ? "OK" : "KO"), h("span.gate-name", g.name),
        h("span.muted", fmtDur(g.durationMs)), h("span.spacer"),
        g.logPath ? h("a.link", { href: fileUrl(g.logPath), target: "_blank", onclick: (e) => e.stopPropagation() }, "journal") : null],
      h("pre.excerpt", g.excerpt || "(pas d'extrait)")))));
}

function scopeBlock(r) {
  if (!r.scope) return null;
  const { changed, outOfScope } = r.scope;
  return h("div.block",
    h("h4", "Périmètre ", h("span.muted", `${changed.length} fichier${changed.length > 1 ? "s" : ""} modifié${changed.length > 1 ? "s" : ""}`),
      outOfScope.length ? h("span.badge.run-ko", `${outOfScope.length} hors périmètre`) : null),
    h("ul.files", changed.map((f) => h("li.mono" + (outOfScope.includes(f) ? ".oos" : ""), f)),
      outOfScope.filter((f) => !changed.includes(f)).map((f) => h("li.mono.oos", f))));
}

function reviewsBlock(r, openKeys) {
  if (!r.reviews.length) return null;
  return h("div.block",
    h("h4", "Relectures"),
    h("div.reviews", r.reviews.map((rv) => reviewCard(r, rv, openKeys))));
}

export function verdictBadge(rv) {
  if (rv.status === "running") return h("span.badge.running", "en cours");
  if (rv.status === "failed") return h("span.badge.run-ko", "échec du relecteur");
  if (rv.verdict === "accepte") return h("span.badge.run-ok", "accepté");
  if (rv.verdict === "correction") return h("span.badge.warn", "correction");
  return h("span.badge", "—");
}

function reviewCard(r, rv, openKeys) {
  const nKo = rv.points.filter((p) => !p.ok).length;
  return h("div.review-card.v-" + (rv.verdict || rv.status),
    h("div.review-head", h("strong", rv.label), verdictBadge(rv), h("span.spacer"), convLink(rv.conversationId, "conversation")),
    rv.summary ? h("div.review-summary", rv.summary) : null,
    rv.points.length ? det(`${r.id}:rev:${rv.reviewer}`, openKeys,
      `${rv.points.length} point${rv.points.length > 1 ? "s" : ""}${nKo ? ` dont ${nKo} à corriger` : ""}`,
      h("ul.points", rv.points.map((p) => h("li",
        h("span.mark." + (p.ok ? "ok" : p.bloquant ? "block" : "ko"), p.ok ? "OK" : p.bloquant ? "BLOQUANT" : "KO"),
        h("div.ptext", h("span", p.texte), p.fichier ? h("div.mono.muted.pfile", p.fichier) : null))))) : null);
}

/* ---------- Diff ---------- */

export function renderDiff(runs, state) {
  if (!runs.length) return empty("Aucun run, donc aucun diff.");
  const sorted = sortRuns(runs);
  if (!state.runId || !sorted.some((r) => r.id === state.runId)) state.runId = sorted[0].id;
  const out = h("div.diff-out");
  const sel = h("select", { value: state.runId, onchange: (e) => { state.runId = e.target.value; load(); } },
    sorted.map((r) => h("option", { value: r.id }, `Tentative ${r.attempt} · ${r.id} · ${RUN_STATUS[r.status]}`)));
  const reload = h("button.btn.small", { onclick: () => load(true) }, "Recharger");
  async function load(force = false) {
    const id = state.runId;
    const run = sorted.find((r) => r.id === id);
    if (force || run?.status === "running") state.cache.delete(id);
    if (!state.cache.has(id)) {
      fill(out, h("div.muted", "Chargement du diff…"));
      try { state.cache.set(id, await api.diff(id)); } catch (e) { fill(out, h("div.error-box", e.message)); return; }
    }
    if (state.runId !== id) return;
    fill(out, diffView(state.cache.get(id)));
  }
  load();
  return h("div.diff-tab", h("div.toolbar.small", sel, reload), out);
}

function diffView(text) {
  if (!text || !text.trim()) return empty("Diff vide.");
  const lines = text.split("\n");
  const max = 6000;
  const pre = h("pre.diff");
  for (const line of lines.slice(0, max)) {
    let cls = "";
    if (line.startsWith("diff --git") || line.startsWith("index ")) cls = "file";
    else if (line.startsWith("+++") || line.startsWith("---")) cls = "file";
    else if (line.startsWith("@@")) cls = "hunk";
    else if (line.startsWith("+")) cls = "add";
    else if (line.startsWith("-")) cls = "del";
    pre.append(h("span.dl" + (cls ? "." + cls : ""), line + "\n"));
  }
  return h("div", lines.length > max ? h("div.muted", `Diff tronqué : ${max} lignes sur ${lines.length}.`) : null, pre);
}

/* ---------- Agents ---------- */

export function renderAgents(runs) {
  if (!runs.length) return empty("Aucun agent n'a encore travaillé sur ce ticket.");
  return h("div.agents", sortRuns(runs).map((r) => h("section.block",
    h("h4", `Tentative ${r.attempt} `, runStatusBadge(r)),
    h("ul.agent-list",
      h("li", h("span.role", "Ouvrier"), convLink(r.worker.conversationId, `conversation ${r.worker.conversationId ?? ""}`),
        h("span.muted", r.worker.model)),
      r.reviews.map((rv) => h("li", h("span.role", `Relecteur · ${rv.label}`),
        convLink(rv.conversationId, `conversation ${rv.conversationId ?? ""}`), verdictBadge(rv)))))));
}

/* ---------- Historique ---------- */

export function renderHistory(history) {
  if (!history.length) return empty("Pas encore d'historique.");
  return timelineList([...history].sort((a, b) => b.at - a.at), false);
}

export function timelineList(events, withTicket = true) {
  return h("ul.timeline", events.map((e) => h("li.lvl-" + e.level,
    h("span.tl-time.mono", { title: new Date(e.at).toLocaleString("fr-FR") }, fmtTime(e.at)),
    h("span.tl-dot"),
    withTicket ? (e.ticketId ? h("a.tl-ticket.mono", { href: `#/ticket/${e.ticketId}` }, e.ticketId) : h("span.tl-ticket")) : null,
    h("span.tl-kind", e.kind),
    h("span.tl-msg", e.message))));
}
