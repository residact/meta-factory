// Vue Arbre : projet → cycles de conception → jalons → epics → tickets. Repli/dépli par nœud (gardé dans
// localStorage), filtre texte, jalon courant mis en avant ; clic sur un ticket → tiroir (#/ticket/<ID>).
// Le cycle choisi dans la barre du haut s'applique : un cycle seul (ses jalons et tickets), ou « tous » groupés par cycle.
import { store } from "./api.js";
import {
  h, fill, statusInfo, statusPill, typeLabel, gatePill, currentMilestone, segBar, statTile, sectionLabel,
  projectPhaseBadge, fmtDateTime, PHASE_LABELS, IN_FACTORY, IN_DESIGN, MS_STATUS,
} from "./ui.js";
import { icon } from "./icons.js";
import { cycleOf } from "./continue.js";
import { generateSheetButton, validateButton, validationBlock } from "./jalon.js";
import {
  cyclesOf, selectedCycle, setSelectedCycle, cycleName, cycleEtatPill, cycleFilterNote, cycleCards, ETAT,
} from "./cycles.js";

/** Ordre des statuts dans les barres : du plus avancé au moins avancé. */
const BAR_ORDER = ["termine", "test_humain", "revue", "verification", "en_cours", "bloque", "pret", "brouillon"];
const DONE = new Set(["termine", "abandonne"]);
const NONE = "__hors_jalon";

const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Texte avec les occurrences de `q` surlignées. */
function hl(text, q) {
  const s = String(text ?? "");
  if (!q) return s;
  const n = norm(s), out = [];
  let i = 0, j;
  while ((j = n.indexOf(q, i)) !== -1) {
    if (j > i) out.push(s.slice(i, j));
    out.push(h("mark", s.slice(j, j + q.length)));
    i = j + q.length;
  }
  out.push(s.slice(i));
  return out;
}

export function mountTree(root) {
  const slug = store.state?.project?.slug ?? "?";
  const KEY = `usine-arbre:${slug}`;
  const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; } })();
  const open = new Set(saved?.open ?? []);
  let initialized = !!saved;
  let hideDone = !!saved?.hideDone;
  let q = "";
  let selected = saved?.selected ?? null;   // id de jalon sélectionné (panneau de droite)
  let lastSig = "", lastSideSig = "";
  const persist = () => localStorage.setItem(KEY, JSON.stringify({ open: [...open], hideDone, selected }));

  const search = h("input.search", { type: "search", placeholder: "Filtrer : id, titre, label, type…",
    oninput: (e) => { q = norm(e.target.value.trim()); render(true); } });
  const hideBox = h("input", { type: "checkbox", checked: hideDone, onchange: (e) => { hideDone = e.target.checked; persist(); render(true); } });
  const info = h("span.muted.small");
  const treeBox = h("ul.tree");
  const cycleBox = h("div.arbre-cycle");
  const scroller = h("div.arbre-scroll", cycleBox, treeBox);
  const side = h("div.arbre-side-inner");
  root.append(h("div.arbre",
    h("div.arbre-main",
      h("div.view-head", h("h2", "Arbre du projet"), h("span.sub", "Jalons, epics et tickets, d'un coup d'œil.")),
      h("div.arbre-tools", search,
        h("button.btn.small", { type: "button", title: "Tout déplier", onclick: () => setAll(true) }, icon("expand", 14), "Tout déplier"),
        h("button.btn.small", { type: "button", title: "Tout replier", onclick: () => setAll(false) }, icon("collapse", 14), "Tout replier"),
        h("label.check", hideBox, "Masquer les terminés"),
        h("span.spacer"), info),
      scroller),
    h("aside.arbre-side", side)));

  /* ---------- Modèle ---------- */

  function model() {
    const st = store.state, cfg = store.config;
    const c = st.conception;
    const tickets = st.tickets;
    const byId = new Map(tickets.map((t) => [t.id, t]));
    // Pas encore de jalon actif (conception en cours) : on montre ceux que le concepteur propose.
    const msList = [...(st.milestones || [])];
    const known = new Set(msList.map((m) => m.id));
    // Jalons proposés par le concepteur (cycle en conception), pas encore approuvés.
    for (const j of c?.jalons || []) if (!known.has(j.id)) { known.add(j.id); msList.push({ id: j.id, title: j.title, status: "a_venir", proposed: true }); }
    for (const t of tickets) {
      if (t.milestone && !known.has(t.milestone)) {
        known.add(t.milestone);
        msList.push({ id: t.milestone, title: cfg.milestones.find((m) => m.id === t.milestone)?.title || "Jalon inconnu", status: "a_venir", unknown: true });
      }
    }
    const bucket = (t) => t.milestone && known.has(t.milestone) ? t.milestone : NONE;
    // Enfants : un ticket s'accroche à son parent (epic ou autre) s'il est dans le même jalon.
    const kids = new Map();
    const tops = new Map();
    for (const t of tickets) {
      const p = t.parent && byId.get(t.parent);
      const k = p && p.id !== t.id && bucket(p) === bucket(t) ? p.id : null;
      if (k) { if (!kids.has(k)) kids.set(k, []); kids.get(k).push(t); }
      else { const b = bucket(t); if (!tops.has(b)) tops.set(b, []); tops.get(b).push(t); }
    }
    const sortT = (a, b) => (a.type === "epic" ? 0 : 1) - (b.type === "epic" ? 0 : 1) || a.id.localeCompare(b.id, "fr", { numeric: true });
    for (const l of [...kids.values(), ...tops.values()]) l.sort(sortT);
    const cycles = cyclesOf(st);
    const cur = cycles.find((x) => x.courant);
    // Cycle d'un jalon : celui que donne le serveur ; un jalon proposé appartient au cycle en conception.
    const msCycle = new Map();
    for (const ms of msList) msCycle.set(ms.id, cycles.find((x) => x.milestones.includes(ms.id))?.n
      ?? (ms.proposed && cur ? cur.n : c?.milestoneCycles?.[ms.id] ?? 1));
    const tCycle = new Map();
    for (const cy of cycles) for (const id of cy.tickets) tCycle.set(id, cy.n);
    const sel = cycles.length > 1 ? selectedCycle(cycles) : "tous";
    return { st, cfg, c, tickets, byId, msList, kids, tops, current: currentMilestone(st.milestones || []), cycles, msCycle, tCycle, sel };
  }

  const matches = (t, cfg) => !q || norm(`${t.id} ${t.title} ${t.labels.join(" ")} ${t.type} ${typeLabel(cfg, t.type)}`).includes(q);

  /** Visible = correspond au filtre (et pas masqué), ou a un descendant visible. Mémoïsé par rendu. */
  function visibility(m) {
    const memo = new Map();
    const vis = (t, seen = new Set()) => {
      if (memo.has(t.id)) return memo.get(t.id);
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      const self = matches(t, m.cfg) && !(hideDone && DONE.has(t.status));
      const any = (m.kids.get(t.id) || []).some((k) => vis(k, seen));
      const r = self || any;
      memo.set(t.id, r);
      return r;
    };
    return vis;
  }

  /** Tous les tickets sous un nœud (descendants compris). */
  function flatten(list, m, out = [], seen = new Set()) {
    for (const t of list) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
      flatten(m.kids.get(t.id) || [], m, out, seen);
    }
    return out;
  }

  function countsOf(list) {
    const n = {};
    for (const t of list) n[t.status] = (n[t.status] || 0) + 1;
    return n;
  }

  function barFor(list, cfg, opts) {
    const n = countsOf(list);
    const total = list.filter((t) => t.status !== "abandonne").length;
    const parts = BAR_ORDER.map((id) => ({ n: n[id] || 0, color: statusInfo(cfg, id).color })).filter((p) => p.n);
    const title = BAR_ORDER.filter((id) => n[id]).map((id) => `${statusInfo(cfg, id).label} : ${n[id]}`).join(" · ");
    return { bar: segBar(parts, total, { title, ...opts }), total, done: n.termine || 0, n };
  }

  /* ---------- Rendu ---------- */

  function render(force = false) {
    const m = model();
    const sig = JSON.stringify([q, hideDone, [...open].sort(), selected, m.sel, m.cycles,
      m.tickets.map((t) => [t.id, t.title, t.status, t.type, t.milestone, t.parent, t.run?.phase, t.run?.status]),
      m.st.milestones, m.c && [m.c.phase, m.c.cycle, m.c.cycles, m.c.lockedMilestones], m.st.factory?.running]);
    if (force || sig !== lastSig) {
      lastSig = sig;
      if (!initialized) {
        open.add("root");
        const cur = m.cycles.find((x) => x.courant);
        if (cur) open.add("cy:" + cur.n);
        if (m.current) open.add("ms:" + m.current.id);
        initialized = true;
      }
      const top = scroller.scrollTop;
      fill(cycleBox, m.sel !== "tous" ? cycleFilterNote(m.cycles) : null);
      fill(treeBox, rootNode(m));
      scroller.scrollTop = top;
      const shown = treeBox.querySelectorAll(".node.ticket, .node.epic").length;
      info.textContent = q || hideDone ? `${shown} ticket${shown > 1 ? "s" : ""} affiché${shown > 1 ? "s" : ""} sur ${m.tickets.length}` : `${m.tickets.length} tickets`;
    }
    renderSide(m);
  }

  function toggle(key) {
    open.has(key) ? open.delete(key) : open.add(key);
    persist();
    render(true);
  }

  function setAll(v) {
    const m = model();
    if (v) {
      open.add("root");
      for (const cy of m.cycles) { open.add("cy:" + cy.n); open.add(`ms:${NONE}:${cy.n}`); }
      for (const ms of m.msList) open.add("ms:" + ms.id);
      open.add("ms:" + NONE);
      for (const t of m.tickets) if (m.kids.has(t.id)) open.add("t:" + t.id);
    } else {
      open.clear(); open.add("root");
    }
    persist();
    render(true);
  }

  /** Un nœud : ligne (chevron, contenu) + enfants. `kids` est une fonction (rendu paresseux si replié). */
  function node(key, cls, rowContent, kids, { onRow, forceOpen = false, hasKids = true } = {}) {
    const isOpen = forceOpen || open.has(key);
    const chev = h("button.chev" + (hasKids ? "" : ".leaf"), { type: "button", title: isOpen ? "Replier" : "Déplier",
      onclick: (e) => { e.stopPropagation(); if (hasKids) toggle(key); } }, icon("chevron", 14));
    const row = h("div.row", { onclick: onRow || (() => hasKids && toggle(key)) }, chev, rowContent);
    const li = h("li.node" + (cls ? "." + cls : "") + (isOpen && hasKids ? ".open" : ""), { dataset: { key } }, row);
    if (hasKids && isOpen) {
      const children = kids();
      li.append(h("ul", children.length ? children : h("li.tree-empty", "Rien à afficher.")));
    }
    return li;
  }

  function rootNode(m) {
    const { st, c, cfg } = m;
    const cy = m.sel !== "tous" ? m.cycles.find((x) => x.n === m.sel) : null;
    const all = cy ? m.tickets.filter((t) => m.tCycle.get(t.id) === cy.n) : m.tickets;
    const { bar, total, done } = barFor(all, cfg, { max: 40 });
    const content = [
      h("span.node-icon", icon("box", 18)),
      h("span.row-title", st.project.name),
      projectPhaseBadge(st.project.phase),
      cy ? h("span.badge.accent", { title: cy.intent || "" }, `cycle ${cy.n} · ${cycleName(cy)}`)
        : m.cycles.length > 1 ? h("span.badge", `${m.cycles.length} cycles`) : null,
      h("span.row-right", bar, h("span.ms-frac", `${done}/${total}`)),
    ];
    return node("root", "root", content, () => rootChildren(m), { forceOpen: !!q });
  }

  function rootChildren(m) {
    const { c } = m;
    const locked = new Set(c?.lockedMilestones || []);
    const msNodes = (list) => list.map((ms) => milestoneNode(m, ms, locked.has(ms.id))).filter(Boolean);
    const out = [];
    if (m.cycles.length < 2) {
      out.push(...msNodes(m.msList));
      const none = milestoneNode(m, { id: NONE, title: "Hors jalon", status: null }, false);
      if (none) out.push(none);
    } else if (m.sel === "tous") {
      for (const cy of [...m.cycles].sort((a, b) => a.n - b.n)) { const n = cycleNode(m, cy, msNodes); if (n) out.push(n); }
    } else {
      out.push(...msNodes(m.msList.filter((ms) => m.msCycle.get(ms.id) === m.sel)));
      const none = milestoneNode(m, { id: NONE, title: "Hors jalon", status: null }, false, m.sel);
      if (none) out.push(none);
      const cy = m.cycles.find((x) => x.n === m.sel);
      if (cy && !out.length && !q) out.push(h("li.tree-empty", ["conception", "validation_conception"].includes(cy.etat)
        ? `Cycle ${cy.n} ${ETAT[cy.etat]} : les jalons apparaîtront quand le concepteur les proposera.` : "Pas encore de jalon ni de ticket dans ce cycle."));
    }
    if (!out.length) out.push(h("li.tree-empty", q ? "Aucun ticket ne correspond au filtre." : "Pas encore de jalon ni de ticket."));
    return out;
  }

  /** Niveau « Cycle n — intention » (vue « tous les cycles ») : état, progression, ticket d'architecture. */
  function cycleNode(m, cy, msNodes) {
    const { cfg } = m;
    const ms = msNodes(m.msList.filter((x) => m.msCycle.get(x.id) === cy.n));
    const none = milestoneNode(m, { id: NONE, title: "Hors jalon", status: null }, false, cy.n);
    if (q && !ms.length && !none) return null;
    const list = m.tickets.filter((t) => m.tCycle.get(t.id) === cy.n);
    const { bar } = barFor(list, cfg, { max: 28 });
    const content = [
      h("span.node-icon", icon("cycle", 15)),
      h("span.cy-num", String(cy.n)),
      h("span.row-title", { title: cy.intent || "" }, cycleName(cy)),
      cycleEtatPill(cy.etat),
      cy.courant ? h("span.badge.accent", "cycle courant") : null,
      cy.architectureTicket ? h("a.tid", { href: "#/ticket/" + cy.architectureTicket, title: "Ticket d'architecture du cycle", onclick: (e) => e.stopPropagation() }, cy.architectureTicket) : null,
      h("span.row-right", h("span.muted.small", cy.milestones.length ? `${cy.milestones.length} jalon${cy.milestones.length > 1 ? "s" : ""}` : ""),
        bar, h("span.ms-frac", { title: "Tickets de travail terminés / total" }, `${cy.progress.done}/${cy.progress.total}`),
        h("button.link-btn.small", { type: "button", title: "N'afficher que ce cycle (partout)", onclick: (e) => { e.stopPropagation(); setSelectedCycle(cy.n); } }, "ce cycle seul")),
    ];
    return node("cy:" + cy.n, "cycle" + (cy.courant ? ".current" : "") + ".cy-" + cy.etat, content,
      () => [...ms, ...(none ? [none] : [])].length ? [...ms, ...(none ? [none] : [])]
        : [h("li.tree-empty", ["conception", "validation_conception"].includes(cy.etat) ? "Le concepteur proposera les jalons de ce cycle." : "Aucun jalon dans ce cycle.")],
      { forceOpen: !!q });
  }

  /** `only` : pour « Hors jalon », ne garder que les tickets de ce cycle. */
  function milestoneNode(m, ms, isLocked, only = null) {
    const { cfg } = m;
    const list = (m.tops.get(ms.id) || []).filter((t) => only == null || m.tCycle.get(t.id) === only);
    const vis = visibility(m);
    const shownTop = list.filter((t) => vis(t));
    const isNone = ms.id === NONE;
    if (isNone && !list.length) return null;
    if (q && !shownTop.length) return null;
    const allIn = flatten(list, m);
    const { bar, total, done, n } = barFor(allIn, cfg);
    const isCurrent = !isNone && m.current?.id === ms.id;
    const key = "ms:" + ms.id + (isNone && only != null ? ":" + only : "");
    const counts = h("span.ms-counts", BAR_ORDER.filter((id) => n[id] && id !== "termine").slice(0, 4)
      .map((id) => h("span", { style: { "--c": statusInfo(cfg, id).color }, title: statusInfo(cfg, id).label }, String(n[id]))));
    const content = isNone
      ? [h("span.node-icon", icon("inbox", 15)), h("span.row-title", "Hors jalon"), h("span.row-sub", "architecture, outillage, tickets sans jalon"),
        h("span.row-right", counts, bar, h("span.ms-frac", `${done}/${total}`))]
      : [h("span.node-icon", icon("flag", 15)), h("span.ms-id", ms.id), h("span.row-title", { title: ms.title }, hl(ms.title, q)),
        isCurrent ? h("span.badge.accent", "jalon courant") : null,
        isLocked ? h("span.badge.locked", icon("lock", 11), "figé") : null,
        ms.proposed ? h("span.badge", { title: "Jalon proposé par le concepteur, pas encore approuvé" }, "proposé") : null,
        h("span.row-right", counts, bar, h("span.ms-frac", `${ms.done ?? done}/${ms.total ?? total}`), gatePill(ms.status),
          ms.readyForSheet && !ms.validation ? generateSheetButton(ms, { small: true, label: "Générer la fiche de test" }) : null,
          ms.validation?.ticketId ? h("a.btn.small.ghost", { href: `#/ticket/${ms.validation.ticketId}`, onclick: (e) => e.stopPropagation(), title: `Ouvrir ${ms.validation.ticketId}` }, "Fiche") : null,
          ms.validation ? validateButton(ms, { small: true, label: "Valider" }) : null)];
    const li = node(key, "ms" + (isCurrent ? ".current" : "") + (isLocked ? ".locked" : ""), content,
      () => shownTop.map((t) => ticketNode(m, t, vis)).concat(!list.length ? [h("li.tree-empty", "Aucun ticket : le pilote découpera ce jalon le moment venu.")]
        : !shownTop.length ? [h("li.tree-empty", "Tous les tickets sont terminés.")] : []),
      { forceOpen: !!q, onRow: () => {
        // Premier clic : sélectionne (et déplie) ; clic sur le jalon déjà sélectionné : replie/déplie.
        if (!isNone && selected !== ms.id) { selected = ms.id; open.add(key); persist(); render(true); return; }
        toggle(key);
      } });
    if (selected === ms.id) li.querySelector(".row").classList.add("selected");
    return li;
  }

  function ticketNode(m, t, vis) {
    const { cfg } = m;
    const children = (m.kids.get(t.id) || []).filter((k) => vis(k));
    const allKids = m.kids.get(t.id) || [];
    const s = statusInfo(cfg, t.status);
    const live = IN_FACTORY.includes(t.status) || t.run?.status === "running";
    const isEpic = t.type === "epic" || allKids.length > 0;
    const go = () => { location.hash = "#/ticket/" + t.id; };
    const lead = isEpic
      ? h("span.node-icon", { style: { color: t.type === "epic" ? "var(--warn)" : "var(--secondary)" } }, icon("layers", 15))
      : h("span.st-dot" + (live ? ".live" : ""), { style: { "--c": s.color }, title: s.label });
    let right;
    if (isEpic && allKids.length) {
      const sub = flatten(allKids, m);
      const b = barFor(sub, cfg, { max: 16 });
      right = [b.bar, h("span.ms-frac", `${b.done}/${b.total}`), statusPill(cfg, t.status)];
    } else {
      right = [
        live && t.run ? h("span.phase.small", PHASE_LABELS[t.run.phase] || t.run.phase) : null,
        t.blockedBy?.length && !DONE.has(t.status) ? h("span.small.warn-text", { title: "Bloqué par " + t.blockedBy.join(", ") }, "attend " + t.blockedBy.join(", ")) : null,
        h("span.pill.type", { dataset: { type: t.type } }, typeLabel(cfg, t.type)),
        statusPill(cfg, t.status),
      ];
    }
    const content = [lead,
      h("a.tid", { href: "#/ticket/" + t.id, onclick: (e) => e.stopPropagation() }, hl(t.id, q)),
      h("span.row-title", { title: t.title }, hl(t.title, q)),
      h("span.row-right", right)];
    const key = "t:" + t.id;
    const cls = (isEpic ? "epic" : "ticket") + (t.status === "termine" ? ".done" : "") + (t.status === "abandonne" ? ".gone" : "");
    // Une feuille ouvre le tiroir ; un epic se replie (son id ouvre le tiroir).
    return node(key, cls, content, () => children.map((k) => ticketNode(m, k, vis)),
      { hasKids: allKids.length > 0, forceOpen: !!q && children.length > 0, onRow: allKids.length ? undefined : go });
  }

  /* ---------- Panneau de droite ---------- */

  function renderSide(m) {
    const { st, cfg, c } = m;
    const msSel = selected && m.msList.find((x) => x.id === selected);
    const sig = JSON.stringify([selected, m.sel, m.cycles, st.project, st.milestones, c && [c.phase, c.cycle, c.cycles, c.lockedMilestones, c.jalons?.length],
      m.tickets.map((t) => [t.status, t.milestone]), st.factory?.running?.length]);
    if (sig === lastSideSig && side.childElementCount) return;
    // Ne pas écraser la carte « Continuer » pendant que l'humain y écrit.
    if (side.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA") return;
    lastSideSig = sig;
    const n = countsOf(m.tickets);
    const total = m.tickets.length;
    const inFactory = m.tickets.filter((t) => IN_FACTORY.includes(t.status)).length;
    const cyc = cycleOf(c);
    fill(side,
      msSel ? milestoneDetail(m, msSel) : null,
      h("section.side-block",
        h("div.eyebrow", "Projet"),
        h("div.side-title", st.project.name),
        h("div.cc-actions", projectPhaseBadge(st.project.phase), h("span.badge", `cycle ${cyc}`),
          m.current ? h("span.badge.accent", `jalon courant ${m.current.id}`) : null),
        st.project.description ? h("div.muted.small", st.project.description) : null,
        h("div.stats",
          statTile(String(total), "tickets"),
          statTile(String(n.termine || 0), "terminés", "ok"),
          statTile(String(inFactory), "en usine", inFactory ? "accent" : ""),
          statTile(String(n.bloque || 0), "bloqués", n.bloque ? "err" : ""))),
      h("section.side-block",
        sectionLabel("Statuts", `${(st.milestones || []).filter((x) => x.status === "valide").length}/${(st.milestones || []).length} jalons validés`),
        h("div.status-legend", cfg.statuses.map((s) => h("span", h("i.st-dot", { style: { "--c": s.color } }), s.label, h("b", String(n[s.id] || 0)))))),
      h("section.side-block", sectionLabel("Cycles", h("span.muted.small", "clic : n'afficher que ce cycle")), cycleCards(m.cycles)),
      IN_DESIGN.includes(st.project.phase) && cyc >= 2
          ? h("div.note.cc-cycle-note", `Cycle ${cyc} en conception : la production continue sur les jalons ouverts. `, h("a.link", { href: "#/conception" }, "Aller à la conception"))
          : null);
  }

  function milestoneDetail(m, ms) {
    const { cfg, c } = m;
    const j = c?.jalons?.find((x) => x.id === ms.id) || cfg.milestones.find((x) => x.id === ms.id) || {};
    const list = flatten(m.tops.get(ms.id) || [], m);
    const { bar, n } = barFor(list, cfg, { max: 40 });
    const locked = (c?.lockedMilestones || []).includes(ms.id);
    return h("section.ms-detail",
      h("div.section-label", h("span", "Jalon sélectionné"),
        h("button.icon-btn", { type: "button", title: "Fermer", onclick: () => { selected = null; persist(); lastSideSig = ""; render(true); } }, icon("x", 14))),
      h("div.ms-detail-title", h("span.ms-id", ms.id), h("strong", ms.title), gatePill(ms.status), locked ? h("span.badge.locked", icon("lock", 11), "figé") : null),
      validationBlock(ms),
      bar,
      h("div.muted.small", `${ms.done ?? n.termine ?? 0} terminé(s) sur ${ms.total ?? list.length}`,
        BAR_ORDER.filter((id) => id !== "termine" && n[id]).map((id) => ` · ${n[id]} ${statusInfo(cfg, id).label.toLowerCase()}`).join("")),
      j.objectif ? h("div", h("div.field-label", "Objectif"), h("div.small", j.objectif)) : null,
      j.sortie?.length ? h("div", h("div.field-label", "Critères de sortie"), h("ul", j.sortie.map((x) => h("li", x)))) : null,
      h("div.cc-actions", h("a.btn.small", { href: `#/tickets?m=${encodeURIComponent(ms.id)}` }, icon("kanban", 13), "Voir dans le kanban")));
  }

  render(true);
  return {
    update(kind) { if (kind === "state") render(); else if (kind === "cycle") render(true); },
    unmount() {},
  };
}
