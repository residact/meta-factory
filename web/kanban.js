// Vue Tickets : kanban par statut, filtres, glisser-déposer.
import { api, store } from "./api.js";
import { h, fill, toast, phaseBar, typeLabel, phaseNotice, PHASE_LABELS, IN_FACTORY } from "./ui.js";
import { openNewTicket } from "./ticketform.js";
import { icon } from "./icons.js";
import { cycleTicketIds, cycleFilterNote, selectedCycle } from "./cycles.js";

const finishedAt = (t) => (t.run?.status === "ok" && t.run.endedAt) || Date.parse(t.updated || t.created || "") || 0;

export function mountKanban(root, { query, queryChanged = () => {} }) {
  const cfg = store.config;
  const f = { m: query.get("m") || "", t: query.get("t") || "", l: query.get("l") || "", q: query.get("q") || "", status: query.get("status") || "" };
  let dragging = null, pending = false, labelSig = null;
  const optimistic = new Map(); // id -> statut en cours d'enregistrement
  const statusOf = (t) => optimistic.get(t.id) ?? t.status;

  if (!cfg.statuses.some(s => s.id === f.status)) f.status = "";
  const board = h("div.board");
  const count = h("span.muted.count");
  const labelSel = h("select", { title: "Label", onchange: (e) => setF("l", e.target.value) });

  const select = (title, key, options) => h("select", { title, onchange: (e) => setF(key, e.target.value), value: f[key] },
    options.map(([v, l]) => h("option", { value: v }, l)));

  const toolbar = h("div.toolbar",
    h("h2", { style: { marginRight: "6px" } }, "Tickets"),
    h("div.filters",
      select("Statut", "status", [["", "Tous les statuts"], ...cfg.statuses.map(s => [s.id, s.label])]),
      select("Jalon", "m", [["", "Tous les jalons"], ...cfg.milestones.map((m) => [m.id, `${m.id} · ${m.title}`])]),
      select("Type", "t", [["", "Tous les types"], ...cfg.types.map((t) => [t.id, t.label])]),
      labelSel,
      h("input.search", {
        type: "search", placeholder: "Filtrer : id, titre, texte…", value: f.q,
        oninput: (e) => setF("q", e.target.value),
      }),
    ),
    count,
    h("span.spacer"),
    h("button.btn.primary", { onclick: () => openNewTicket() }, icon("plus", 14), "Nouveau ticket"),
  );
  const notice = h("div.kanban-notice");
  const cycleBox = h("div.kanban-cycle");
  let noticePhase, cycleIds = null, cycleSig;
  root.append(h("div.kanban-view", toolbar, notice, cycleBox, board));

  function renderNotice() {
    // Filtre de cycle (sélecteur de la barre du haut) : un milestone choisi à la main passe outre.
    cycleIds = f.m ? null : cycleTicketIds();
    const cs = JSON.stringify([f.m, selectedCycle(), cycleIds && [...cycleIds]]);
    if (cs !== cycleSig) { cycleSig = cs; fill(cycleBox, f.m ? null : cycleFilterNote()); }
    if (store.phase === noticePhase) return;
    noticePhase = store.phase;
    fill(notice, phaseNotice(noticePhase, store.state.conception?.cycle ?? 1));
  }

  function setF(k, v) {
    f[k] = v;
    const p = new URLSearchParams();
    for (const [key, val] of Object.entries(f)) if (val) p.set(key, val);
    const qs = p.toString();
    const hash = "#/tickets" + (qs ? "?" + qs : "");
    history.replaceState(null, "", hash);
    queryChanged(hash);
    renderNotice();
    render(true);
  }

  function refreshLabels() {
    const labels = [...new Set(store.state.tickets.flatMap((t) => t.labels))].sort();
    const sig = labels.join("|");
    if (sig === labelSig) return;
    labelSig = sig;
    fill(labelSel, h("option", { value: "" }, "Tous les labels"), ...labels.map((l) => h("option", { value: l }, l)));
    if (f.l && !labels.includes(f.l)) labelSel.append(h("option", { value: f.l }, f.l));
    labelSel.value = f.l;
  }

  function matches(t) {
    if (f.status && statusOf(t) !== f.status) return false;
    if (cycleIds && !cycleIds.has(t.id)) return false;
    if (f.m && t.milestone !== f.m) return false;
    if (f.t && t.type !== f.t) return false;
    if (f.l && !t.labels.includes(f.l)) return false;
    if (f.q) {
      const q = f.q.trim().toLowerCase();
      const hay = `${t.id} ${t.title} ${t.labels.join(" ")} ${t.body}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function render(force = false) {
    if (dragging) { pending = true; return; }
    refreshLabels();
    const exact = f.q.trim().toLowerCase();
    const filtered = store.state.tickets.filter(matches);
    // Un identifiant exact ouvre directement la bonne colonne, même si d’autres tickets le citent.
    const target = exact && filtered.find(t => t.id.toLowerCase() === exact);
    const tickets = target ? [target] : filtered;
    count.textContent = `${tickets.length} ticket${tickets.length > 1 ? "s" : ""}`;

    const columns = new Map([...board.children].map(c => [c.dataset.status, c]));
    const boardScroll = board.scrollLeft;
    board.classList.toggle("single", !!f.status);
    cfg.statuses.forEach((s) => {
      const items = tickets.filter((t) => statusOf(t) === s.id)
        .sort((a, b) => s.id === "termine"
          ? finishedAt(b) - finishedAt(a) || b.id.localeCompare(a.id, "fr", { numeric: true })
          : a.priority - b.priority || a.id.localeCompare(b.id));
      const previous = columns.get(s.id);
      const hidden = f.status ? f.status !== s.id : !!f.q && !items.length;
      // Une mise à jour dans une autre colonne ne doit pas détacher la carte sous le pointeur.
      const columnSig = JSON.stringify([hidden, items.map(t => [
        t.id, t.title, t.type, t.priority, t.milestone, t.labels, t.assignee, t.blockedBy, t.updated,
        t.run?.id, t.run?.phase, t.run?.status, t.run?.error, t.run?.paused, t.run?.attempt, optimistic.has(t.id),
      ])]);
      if (previous?.ticketSignature === columnSig) {
        if (force) previous.querySelector(".col-body").scrollTop = 0;
        return;
      }
      const body = h("div.col-body", items.map(card));
      const col = h("section.col", { dataset: { status: s.id }, style: { "--c": s.color } },
        h("header.col-head", h("span.col-dot"), h("span.col-title", s.label), h("span.col-count", String(items.length))),
        body);
      col.addEventListener("dragover", (e) => { if (!dragging) return; e.preventDefault(); col.classList.add("over"); });
      col.addEventListener("dragleave", (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove("over"); });
      col.addEventListener("drop", (e) => { e.preventDefault(); col.classList.remove("over"); onDrop(e, s.id); });
      col.ticketSignature = columnSig;
      col.hidden = hidden;
      const y = previous?.querySelector(".col-body").scrollTop ?? 0;
      if (previous) previous.replaceWith(col); else board.append(col);
      body.scrollTop = force ? 0 : y;
    });
    const empty = board.querySelector(".empty");
    if (tickets.length || !f.q) empty?.remove();
    else if (!empty) board.append(h("div.empty","Aucun ticket trouvé"));
    board.scrollLeft = force ? 0 : boardScroll;
  }

  function card(t) {
    const active = t.run && t.run.status === "running";
    const failed = t.run && t.run.status === "ko" && t.status === "bloque";
    const el = h("a.card" + (IN_FACTORY.includes(t.status) ? ".infactory" : "") + (optimistic.has(t.id) ? ".saving" : ""), {
      href: "#/ticket/" + encodeURIComponent(t.id), draggable: "false", dataset: { id: t.id },
      onkeydown: (e) => { if (e.key === " ") { e.preventDefault(); el.click(); } },
      ondragstart: (e) => {
        dragging = t.id;
        e.dataTransfer.setData("text/plain", t.id);
        e.dataTransfer.effectAllowed = "move";
        requestAnimationFrame(() => el.classList.add("dragging"));
      },
      ondragend: () => {
        el.classList.remove("dragging");
        dragging = null;
        for (const c of board.querySelectorAll(".col.over")) c.classList.remove("over");
        if (pending) { pending = false; render(true); }
      },
    },
      h("div.card-head",
        h("span.card-grip", { draggable: "true", title: "Déplacer le ticket", onclick: e => e.preventDefault() }, icon("move", 14)),
        h("span.tid", t.id),
        h("span.pill.type", { dataset: { type: t.type } }, typeLabel(cfg, t.type)),
        h("span.spacer"),
        h("span.prio.p" + t.priority, { title: ["", "Priorité haute", "Priorité normale", "Priorité basse"][t.priority] }, "P" + t.priority)),
      h("div.card-title", t.title),
      (t.milestone || t.labels.length || t.assignee?.startsWith("externe")) ? h("div.card-meta",
        t.assignee?.startsWith("externe") ? h("span.tag.ext-ai", { title: "Pris en charge par une IA externe" }, t.assignee) : null,
        t.milestone ? h("span.tag.milestone", t.milestone) : null,
        t.labels.map((l) => h("span.tag", l))) : null,
      t.blockedBy.length ? h("div.card-blocked", "Bloqué par ", t.blockedBy.join(", ")) : null,
      active ? h("div.card-run" + (t.run.paused ? ".paused" : ""),
        h("div.run-line",
          t.run.paused ? h("span.phase.paused", { title: "Suspendu par la pause de la factory : reprendra à cette phase" }, icon("pause", 11), "en pause") : null,
          h("span.phase", PHASE_LABELS[t.run.phase] || t.run.phase), h("span.muted", `essai ${t.run.attempt}`),
          h("span.spacer"), h("span.muted.mono", { dataset: { since: t.run.startedAt } }, "")),
        phaseBar(t.run)) : null,
      failed && t.run.error ? h("div.card-error", { title: t.run.error }, t.run.error) : null,
    );
    return el;
  }

  async function onDrop(e, status) {
    const id = e.dataTransfer.getData("text/plain") || dragging;
    const t = store.state.tickets.find((x) => x.id === id);
    if (!t || t.status === status) return;
    optimistic.set(id, status);
    dragging = null;
    render(true);
    try {
      const updated = await api.patchTicket(id, { status });
      store.putTicket(updated);
      toast(`${id} → ${cfg.statuses.find((s) => s.id === status)?.label || status}`, "ok");
    } catch (err) {
      toast(err.message.includes(id) ? err.message : `${id} : ${err.message}`, "error");
    }
    optimistic.delete(id);
    render(true);
  }

  renderNotice();
  render(true);
  return {
    update(kind) { if (kind === "state" || kind === "cycle") { renderNotice(); render(kind === "cycle"); } },
    unmount() {},
  };
}
