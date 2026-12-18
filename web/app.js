// Point d'entrée : chargement, barre du haut, routage par hash, distribution des mises à jour.
import { api, store, connectStream } from "./api.js";
import { h, clear, fill, append, tickElapsed, toast } from "./ui.js";
import { mountKanban } from "./kanban.js";
import { mountConception } from "./conception.js";
import { mountProjectSwitch, mountWelcome, onProjectSwitch, landingHash } from "./projects.js";
import { mountDashboard } from "./dashboard.js";
import { mountPilot, mountConversationView } from "./conversation.js";
import { mountDoctor } from "./doctor.js";
import { mountTicket } from "./ticket.js";
import { mountTree } from "./arbre.js";
import { mountStaff } from "./staff.js";
import { icon } from "./icons.js";
import { mountCyclePicker } from "./cycles.js";
import { openContinueModal } from "./continue.js";
import { loadPlugins } from "./plugins.js";

const plugins = await loadPlugins();
Object.assign(api, plugins.api);
import { mountMetrics } from "./metrics.js";
import { mountSnapshots } from "./snapshots.js";

const main = document.getElementById("main");
const drawer = document.getElementById("drawer");
const backdrop = document.getElementById("drawer-backdrop");

let base = null;          // { key, view }
let panel = null;         // { id, view }
let lastBaseHash = "#/tickets";
let projectSwitch = null;
let cyclePicker = null;
const TABS = ["conception", "arbre", "tickets", "doctor", ...plugins.tabs.map(t => t.id), "snapshots", "usine", "pilote", "personnel", "conversation", "ticket"];
/** Onglet allumé pour une vue qui n'a pas le sien. */
const TAB_OF = { ...Object.fromEntries(plugins.tabs.filter(t => t.parent).map(t => [t.id, t.parent])), conversation: null };
/** Onglets de la barre du haut : [clé, libellé, icône, infobulle]. */
const NAV = [
  ["conception", "Conception", "pen", "Entretien avec le concepteur, document de conception, cycles"],
  ["arbre", "Arbre", "tree", "Vue en arbre du projet : jalons, epics, tickets"],
  ["tickets", "Tickets", "kanban", "Kanban des tickets"],
  ["pilote", "Pilote", "chat", "Conversation avec le pilote"],
  ["doctor", "Doctor", "activity", "Analyse des tickets et propositions"],
  ...plugins.tabs.filter(t => t.label).map(t => [t.id, t.label, t.icon ?? "box", t.title ?? t.label]),
  ["snapshots", "Snapshots", "history", "Points de sauvegarde git du projet et des tickets, rollback"],
  ["usine", "Factory", "activity", "Tableau de bord de la factory"],
  ["personnel", "Personnel", "users", "Modèles, réflexion et limites des agents"],
];

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, query = ""] = raw.split("?");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  return { parts, query: new URLSearchParams(query) };
}

function mountBase(name, arg, query) {
  const tab = plugins.tabs.find(t => t.id === name);
  if (tab) return tab.mount(main, { arg, query, api, store }) ?? {};
  switch (name) {
    case "conception": return mountConception(main);
    case "usine": return arg === "mesures" ? mountMetrics(main) : mountDashboard(main);
    case "snapshots": return mountSnapshots(main);
    case "pilote": return mountPilot(main);
    case "doctor": return mountDoctor(main);
    case "arbre": return mountTree(main);
    case "personnel": return mountStaff(main, arg);
    case "conversation": return mountConversationView(main, arg);
    default: return mountKanban(main, { query, queryChanged(hash) {
      lastBaseHash = hash;
      base.key = "tickets/?" + parseHash().query;
    } });
  }
}

function disabled(id) {
  const tab = plugins.tabs.find(t => t.id === id);
  return tab?.enabled && !tab.enabled(store.config);
}

function route() {
  if (!store.config || !store.state) return;
  const { parts, query } = parseHash();
  const hasProject = !!store.state.project;
  document.getElementById("tabs").hidden = !hasProject;
  if (!hasProject) {
    closeDrawer();
    if (base?.key !== "accueil") {
      base?.view.unmount?.();
      clear(main);
      main.className = "view-accueil";
      base = { key: "accueil", view: mountWelcome(main) };
    }
    return;
  }
  if (!parts[0] || !TABS.includes(parts[0]) || disabled(parts[0])) {
    // Page d'arrivée : la conception tant qu'elle n'est pas approuvée, sinon le kanban.
    history.replaceState(null, "", landingHash(store.phase));
    return route();
  }
  const name = parts[0];
  const ticketId = name === "ticket" ? parts[1] : null;

  if (!ticketId) lastBaseHash = location.hash || "#/tickets";
  if (!ticketId || !base) {
    const baseName = ticketId ? "tickets" : name;
    const key = ticketId ? "tickets?" : `${baseName}/${parts[1] || ""}?${query}`;
    if (baseName === "personnel" && base?.name === "personnel" && base.key !== key) {
      // Changer de sous-onglet sans perdre les réglages en attente.
      base.key = key;
      base.view.selectTab(parts[1]);
    } else if (!base || base.key !== key) {
      base?.view.unmount?.();
      clear(main);
      main.className = "view-" + baseName;
      base = { key, name: baseName, view: mountBase(baseName, parts[1], ticketId ? new URLSearchParams() : query) };
    }
  }

  if (ticketId) {
    if (!panel || panel.id !== ticketId) {
      panel?.view.unmount?.();
      clear(drawer);
      panel = { id: ticketId, view: mountTicket(drawer, ticketId, closePanel) };
    }
    drawer.hidden = false;
    backdrop.hidden = false;
  } else closeDrawer();

  const active = ticketId ? (base?.name || "tickets") : name in TAB_OF ? TAB_OF[name] : name;
  for (const a of document.querySelectorAll("#tabs a")) {
    const selected = a.dataset.tab === active;
    a.classList.toggle("active", selected);
    if (selected) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    if (selected) {
      const nav = a.parentElement;
      if (a.offsetLeft < nav.scrollLeft) nav.scrollLeft = a.offsetLeft;
      else if (a.offsetLeft + a.offsetWidth > nav.scrollLeft + nav.clientWidth)
        nav.scrollLeft = a.offsetLeft + a.offsetWidth - nav.clientWidth;
    }
  }
}

function closeDrawer() {
  if (!panel) return;
  panel.view.unmount?.();
  panel = null;
  clear(drawer);
  drawer.hidden = true;
  backdrop.hidden = true;
}

function closePanel() {
  location.hash = lastBaseHash;
}

/** Recharge config + état (projet ouvert ou créé, changement de phase), puis remonte la vue. */
let reloading = null;
async function reloadAll(hash) {
  reloading = (async () => {
    const [config, state] = await Promise.all([api.config(), api.state()]);
    store.config = config;
    buildTabs();
    store.state = state;
    seenProject = projectKey();
  })();
  try {
    await reloading;
  } finally {
    reloading = null;
  }
  renderLinks();
  renderTopbar();
  base?.view.unmount?.();
  base = null;
  closeDrawer();
  if (hash !== undefined) {
    lastBaseHash = hash || "#/tickets";
    if (location.hash !== hash) { history.replaceState(null, "", hash); }
  }
  route();
}
onProjectSwitch(reloadAll);

/** Le flux d'état dit que le projet ouvert (ou sa phase) a changé : la config (types, jalons) doit suivre. */
let seenProject = null;
const projectKey = () => (store.state?.project ? `${store.state.project.slug}|${store.state.project.phase}` : "");
function watchProject() {
  const key = projectKey();
  if (seenProject === null) { seenProject = key; return; }
  if (key === seenProject || reloading) return;
  const slugChanged = key.split("|")[0] !== seenProject.split("|")[0];
  seenProject = key;
  const p = store.state.project;
  if (slugChanged) {
    reloadAll(p ? landingHash(p.phase) : "#/").catch((e) => console.error(e));
    return;
  }
  // Même projet, nouvelle phase : les jalons et types peuvent avoir changé ; la page Conception suit d'elle-même.
  api.config().then((c) => {
    store.config = c;
    renderTopbar();
    if (base && !base.key.startsWith("conception")) {
      base.view.unmount?.();
      base = null;
      route();
    }
  }).catch(() => {});
}

/* ---------- Barre du haut ---------- */

function renderTopbar() {
  const { config, state } = store;
  const name = state?.project?.name || config?.project?.name;
  document.title = name ? `Factory · ${name}` : "Factory";
  projectSwitch?.render();
  cyclePicker?.render();
  const conn = document.getElementById("conn");
  conn.className = "conn " + (store.connected ? "on" : "off");
  conn.querySelector(".txt").textContent = store.connected ? "En direct" : "Reconnexion…";

  for (const button of plugins.buttons) {
    button.element.hidden = button.visible ? !button.visible({ api, store }) : !state?.project;
  }
  renderTabCounts();
  const mini = clear(document.getElementById("factory-mini"));
  const f = state?.factory;
  if (!f) return;
  // Sobre quand tout va bien ; les alertes (pause, modèle injoignable) prennent la place.
  append(mini, [
    h("span.mini-item." + (f.paused ? "warn" : "ok"), { title: f.paused ? "Factory en pause" : "Factory en marche : ouvriers au travail / maximum" },
      f.paused ? "En pause · " : "", h("span.mono", `${f.running.length}/${f.parallel}`), " ouvriers"),
    f.model.ok ? null : h("span.mini-item.err", { title: f.model.error || f.model.url }, "Modèle injoignable"),
    f.pilot.busy ? h("span.mini-item.busy", "Pilote actif") : null,
  ]);
}

/** Onglets : construits une fois, puis seuls les compteurs (ce qui attend l'humain) changent. */
function buildTabs() {
  const nav = clear(document.getElementById("tabs"));
  for (const [key, label, ico, title] of NAV) {
    if (disabled(key)) continue;
    nav.append(h("a", { href: `#/${key}`, dataset: { tab: key }, title },
      icon(ico, 15), h("span.tab-label", label), h("span.tab-count")));
  }
}
function renderTabCounts() {
  const st = store.state;
  const c = st?.conception;
  const counts = {
    pilote: st?.research?.includes("pilote") ? "!" : 0,
    doctor: st?.research?.includes("doctor") ? "!" : 0,
    tickets: st?.tickets?.filter((t) => t.status === "test_humain").length || 0,
    conception: c && (c.phase === "validation_conception" || (c.phase === "conception" && (c.questions || c.assets?.some((a) => a.decision === null)))) ? "!" : 0,
  };
  for (const a of document.querySelectorAll("#tabs a")) {
    const n = counts[a.dataset.tab];
    const el = a.querySelector(".tab-count");
    if (!el) continue;
    el.textContent = n ? String(n) : "";
    el.title = a.dataset.tab === "tickets" && n ? `${n} ticket(s) en test humain` : n ? "Attend ta réponse" : "";
  }
}

function renderLinks() {
  const box = clear(document.getElementById("links"));
  for (const l of store.config?.links || []) {
    box.append(h("a.ext", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, l.label));
  }
}

/* ---------- Démarrage ---------- */

async function boot() {
  try {
    const [config, state] = await Promise.all([api.config(), api.state()]);
    store.config = config;
    store.state = state;
  } catch (e) {
    fill(main, h("div.boot.error", `Impossible de joindre la factory : ${e.message}. Nouvel essai dans 3 s…`));
    setTimeout(boot, 3000);
    return;
  }
  projectSwitch = mountProjectSwitch(document.getElementById("project-switch"));
  cyclePicker = mountCyclePicker(document.getElementById("cycle-pick"), { onNewCycle: openContinueModal });
  buildTabs();
  for (const button of plugins.buttons) {
    const el = h("button.btn", { id: button.id, type: "button", title: button.title ?? button.label,
      onclick: event => button.onClick(event, { api, store }) }, button.icon ? icon(button.icon, 13) : null, button.label);
    const anchor = document.getElementById(button.id);
    if (anchor) anchor.replaceWith(el);
    else document.getElementById("links").before(el);
    button.element = el;
  }
  renderLinks();
  renderTopbar();
  store.on((kind, payload) => {
    if (kind === "state") watchProject();
    if (kind !== "timeline") renderTopbar();
    base?.view.update?.(kind, payload);
    panel?.view.update?.(kind, payload);
  });
  connectStream();
  window.addEventListener("hashchange", route);
  route();
}

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !panel || document.querySelector(".overlay")) return;
  if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) { e.target.blur(); return; }
  closePanel();
});
backdrop.addEventListener("click", closePanel);
setInterval(tickElapsed, 1000);
boot();
