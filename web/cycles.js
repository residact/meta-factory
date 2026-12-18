// Cycles de conception : vue normalisée (état, jalons, tickets, progression), cycle sélectionné partout
// (mémorisé par projet) et sélecteur de la barre du haut.
//
// Sélection : « auto » suit le cycle courant (choix par défaut, et après « Nouveau cycle ») ; un numéro choisi
// à la main reste tant qu'il existe ; « tous » montre tout, groupé par cycle là où c'est utile.
import { store } from "./api.js";
import { h, fill, fmtDateTime } from "./ui.js";
import { icon } from "./icons.js";

export const ETAT = {
  conception: "en conception", validation_conception: "en validation", architecture: "architecture",
  production: "en production", termine: "terminé",
};
const NOT_WORK = new Set(["epic", "architecture", "test_humain"]);
const DESIGN = new Set(["conception", "validation_conception", "architecture"]);

/** Intention raccourcie pour un titre (« Planètes, vol newtonien… »). */
export function shortIntent(s, max = 34) {
  const t = String(s || "").replace(/^Création du (?:jeu|projet)\s*:\s*/i, "").trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
}
/** Titre d'un cycle : « Cycle 2 — Planètes, vol… » ; le 1er sans intention : « Création du projet ». */
export const cycleName = (cy) => (cy.n === 1 && !shortIntent(cy.intent) ? "Création du projet" : shortIntent(cy.intent, 80) || `Cycle ${cy.n}`);

/**
 * Cycles du projet ouvert, toujours au moins le cycle 1. Utilise la vue riche du serveur (etat, milestones,
 * tickets, progress) ; sinon (usine plus ancienne) la recalcule avec la même règle.
 */
export function cyclesOf(st = store.state) {
  const c = st?.conception;
  if (!st?.project) return [];
  const raw = c?.cycles?.length ? c.cycles : [{ n: 1, intent: "Création du projet", startedAt: null, approvedAt: c?.approvedAt ?? null, architectureTicket: c?.architectureTicket ?? null }];
  if (raw.every((x) => x.etat && Array.isArray(x.tickets))) return [...raw].sort((a, b) => a.n - b.n);
  const cur = Number.isFinite(c?.cycle) ? c.cycle : 1;
  const ms = st.milestones || [];
  const msCycle = (id) => c?.milestoneCycles?.[id] ?? c?.jalons?.find((j) => j.id === id)?.cycle ?? 1;
  const starts = raw.map((x) => ({ n: x.n, at: x.startedAt || 0 }));
  const cycleOfTicket = (t) => {
    if (t.milestone) return msCycle(t.milestone);
    const arch = raw.find((x) => x.architectureTicket === t.id);
    if (arch) return arch.n;
    const created = Date.parse(t.created);
    return [...starts].reverse().find((x) => created >= x.at)?.n ?? 1;
  };
  const phase = st.project.phase;
  return [...raw].sort((a, b) => a.n - b.n).map((x) => {
    const milestones = ms.filter((m) => msCycle(m.id) === x.n).map((m) => m.id);
    const tickets = (st.tickets || []).filter((t) => cycleOfTicket(t) === x.n);
    const work = tickets.filter((t) => !NOT_WORK.has(t.type));
    const allValid = milestones.length > 0 && milestones.every((id) => ms.find((m) => m.id === id)?.status === "valide");
    return {
      n: x.n, intent: x.intent, startedAt: x.startedAt || null, approvedAt: x.approvedAt ?? null, architectureTicket: x.architectureTicket ?? null,
      courant: x.n === cur, etat: x.n === cur && phase !== "production" ? phase : allValid ? "termine" : "production",
      milestones, tickets: tickets.map((t) => t.id),
      progress: { done: work.filter((t) => t.status === "termine").length, total: work.filter((t) => t.status !== "abandonne").length },
    };
  });
}
export const currentCycle = (list = cyclesOf()) => list.find((x) => x.courant) ?? list.at(-1) ?? null;
/** Le jalon `id` appartient au cycle… (1 par défaut). */
export const milestoneCycle = (id, list = cyclesOf()) => list.find((x) => x.milestones.includes(id))?.n ?? store.state?.conception?.milestoneCycles?.[id] ?? 1;

/* ---------- Sélection (mémorisée par projet) ---------- */

const keyOf = () => `usine-cycle:${store.state?.project?.slug ?? "?"}`;
function readSel() {
  try { return JSON.parse(localStorage.getItem(keyOf())) || { v: "auto" }; } catch { return { v: "auto" }; }
}
/** Le choix brut : "auto" (cycle courant), "tous", ou un numéro. */
export const cycleChoice = () => readSel().v;

/** Cycle affiché : "tous" ou un numéro de cycle existant (par défaut le cycle courant). */
export function selectedCycle(list = cyclesOf()) {
  const v = readSel().v;
  if (v === "tous") return "tous";
  if (typeof v === "number" && list.some((x) => x.n === v)) return v;
  return currentCycle(list)?.n ?? 1;
}
/** Change le cycle affiché partout ("auto", "tous" ou un numéro ; le cycle courant redevient « auto »). */
export function setSelectedCycle(v) {
  const cur = currentCycle()?.n;
  localStorage.setItem(keyOf(), JSON.stringify({ v: v === cur ? "auto" : v }));
  store.emit("cycle");
}
/** Le cycle sélectionné (objet) ou null pour « tous ». */
export function selectedCycleObj(list = cyclesOf()) {
  const s = selectedCycle(list);
  return s === "tous" ? null : list.find((x) => x.n === s) ?? null;
}
/** Ensemble des ids de tickets du cycle sélectionné, ou null (« tous » : pas de filtre). */
export function cycleTicketIds(list = cyclesOf()) {
  if (list.length < 2) return null;
  const cy = selectedCycleObj(list);
  return cy ? new Set(cy.tickets) : null;
}

/** Rappel discret quand un filtre de cycle est actif : « Cycle 1 seulement · afficher tous ». */
export function cycleFilterNote(list = cyclesOf()) {
  const cy = list.length > 1 ? selectedCycleObj(list) : null;
  if (!cy) return null;
  return h("div.cycle-note",
    icon("cycle", 13),
    h("span", h("b", `Cycle ${cy.n} seulement`), ` · ${cycleName(cy)}`),
    h("button.link-btn", { type: "button", onclick: () => setSelectedCycle("tous") }, "afficher tous les cycles"));
}

/** Pastille d'état d'un cycle. */
export function cycleEtatPill(etat) {
  return h("span.cy-etat.cy-" + etat, ETAT[etat] || etat);
}
/** Mini barre de progression (tickets terminés / tickets de travail). */
export function cycleProgress(p, { wide = false } = {}) {
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  return h("span.cy-prog" + (wide ? ".wide" : ""), { title: `${p.done} ticket(s) terminé(s) sur ${p.total}` },
    h("span.cy-bar", h("i", { style: { width: pct + "%" } })), h("span.mono.small", p.total ? `${p.done}/${p.total}` : "—"));
}

/** Liste verticale des cycles (panneau latéral) : clic = n'afficher que ce cycle ; « Tous » en bas. */
export function cycleCards(list = cyclesOf()) {
  const sel = selectedCycle(list);
  return h("div.cy-cards",
    [...list].reverse().map((cy) => h("button.cy-card" + (sel === cy.n ? ".active" : "") + (cy.courant ? ".courant" : ""), {
      type: "button", title: cy.intent || "", onclick: () => setSelectedCycle(sel === cy.n ? "tous" : cy.n),
    },
      h("span.cy-num", String(cy.n)),
      h("span.cypick-body",
        h("span.cypick-row", h("strong", cycleName(cy)), cy.courant ? h("span.badge.accent", "courant") : null),
        h("span.cypick-row", cycleEtatPill(cy.etat), cycleProgress(cy.progress)),
        h("span.muted.small", cy.startedAt ? `depuis le ${fmtDateTime(cy.startedAt)}` : "dès la création")))),
    list.length > 1 ? h("button.cy-card.all" + (sel === "tous" ? ".active" : ""), { type: "button", onclick: () => setSelectedCycle("tous") },
      h("span.cy-num", icon("layers", 13)), h("span.cypick-body", h("strong", "Tous les cycles"))) : null);
}

/* ---------- Sélecteur de la barre du haut ---------- */

/**
 * Pastille « Cycle 2 · Planètes, vol… ▾ » ; menu : chaque cycle (numéro, intention, état, progression, dates),
 * « Tous les cycles », puis « ＋ Nouveau cycle… » (production seulement).
 */
export function mountCyclePicker(host, { onNewCycle } = {}) {
  let open = false, sig = "";
  const button = h("button.cypick-btn", { type: "button", onclick: (e) => { e.stopPropagation(); toggle(); } });
  const menu = h("div.cypick-menu", { hidden: true, onclick: (e) => e.stopPropagation() });
  fill(host, button, menu);
  document.addEventListener("click", () => { if (open) toggle(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && open) toggle(false); });

  function toggle(v = !open) {
    open = v;
    menu.hidden = !open;
    button.classList.toggle("open", open);
    if (open) { renderMenu(); (menu.querySelector(".cypick-item.active") || menu.querySelector(".cypick-item"))?.focus(); }
    else if (menu.contains(document.activeElement)) button.focus();
  }
  const choose = (v) => { toggle(false); setSelectedCycle(v); };

  function renderMenu() {
    const list = cyclesOf();
    const sel = selectedCycle(list);
    const cur = currentCycle(list);
    const canNew = store.phase === "production";
    const why = canNew ? "" : cur && DESIGN.has(cur.etat)
      ? `Le cycle ${cur.n} est ${ETAT[cur.etat]} : termine-le avant d'en ouvrir un autre.`
      : "Possible une fois le projet en production.";
    const total = (store.state?.tickets || []).length;
    const item = (cls, onclick, num, line1, line2, on) => h("button.cypick-item" + cls, { type: "button", role: "menuitemradio", "aria-checked": on ? "true" : "false", onclick },
      num, h("span.cypick-body", h("span.cypick-row", line1), h("span.cypick-meta", line2)),
      on ? h("span.cypick-check", icon("check", 15)) : null);
    fill(menu,
      h("div.cypick-title", "Cycle affiché partout"),
      h("div.cypick-list", { role: "menu" },
        [...list].reverse().map((cy) => item((sel === cy.n ? ".active" : "") + (cy.courant ? ".courant" : ""), () => choose(cy.n),
          h("span.cy-num", String(cy.n)),
          [h("strong", { title: cy.intent || "" }, cycleName(cy)), cy.courant ? h("span.badge.accent", "courant") : null],
          [cycleEtatPill(cy.etat), cycleProgress(cy.progress),
            h("span", cy.milestones.length ? `jalons ${cy.milestones.join(", ")}` : cy.startedAt ? `depuis le ${fmtDateTime(cy.startedAt)}` : "")],
          sel === cy.n)),
        h("div.cypick-sep"),
        item(sel === "tous" ? ".active" : "", () => choose("tous"), h("span.cy-num", icon("layers", 13)),
          h("strong", "Tous les cycles"), h("span", `${list.length} cycle${list.length > 1 ? "s" : ""} · ${total} tickets`), sel === "tous")),
      h("div.cypick-foot",
        h("button.btn.small" + (canNew ? ".primary" : ""), {
          type: "button", disabled: !canNew, title: why || "Ouvrir un nouveau cycle de conception (la production continue)",
          onclick: () => { toggle(false); onNewCycle?.(); },
        }, icon("plus", 13), "Nouveau cycle…"),
        h("span.muted.small", why || "La production continue pendant la conception.")));
  }
  // Clavier : flèches haut/bas entre les cycles, Entrée pour choisir, Échap pour fermer.
  menu.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...menu.querySelectorAll(".cypick-item, .cypick-foot .btn:not(:disabled)")];
    const i = items.indexOf(document.activeElement);
    items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  });
  button.addEventListener("keydown", (e) => { if (e.key === "ArrowDown" && !open) { e.preventDefault(); toggle(true); } });

  function render() {
    const p = store.state?.project;
    host.hidden = !p;
    if (!p) return;
    const list = cyclesOf();
    const sel = selectedCycle(list);
    const cy = sel === "tous" ? null : list.find((x) => x.n === sel);
    const s = JSON.stringify([p.slug, sel, list.map((x) => [x.n, x.intent, x.etat, x.courant, x.progress])]);
    if (s === sig) return;
    sig = s;
    fill(button,
      h("span.cy-ico", icon("cycle", 13)),
      cy ? [h("span.cypick-n", `Cycle ${cy.n}`), h("span.cypick-intent", cycleName(cy))] : h("span.cypick-n", "Tous les cycles"),
      cy && !cy.courant ? h("span.cypick-flag", { title: "Ce n'est pas le cycle courant" }, "passé") : null,
      h("span.pswitch-caret", "▾"));
    button.setAttribute("aria-haspopup", "menu");
    button.classList.toggle("filtering", !!cy && list.length > 1 && !cy.courant);
    button.title = cy ? `Cycle ${cy.n} — ${cy.intent || ""} (${ETAT[cy.etat]}). Cliquer pour changer de cycle.` : "Tous les cycles";
    if (open) renderMenu();
  }
  render();
  return { render };
}
