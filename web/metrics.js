import { extensions } from "./plugins.js";
// Onglet Factory › Mesures (GET /api/metrics) : temps d'inférence, débit, cache, heures de travail, phases,
// réussite par type, contrôles. Graphiques faits main (HTML et SVG), une seule échelle par graphique,
// infobulle au survol ; rien à télécharger.
import { api, store, isMissingRoute, RESTART_HINT } from "./api.js";
import { h, fill, fmtDur, fmtTokens, fmtDateTime, fmtAgo, typeLabel, statusInfo, segBar, PHASE_LABELS, PHASES } from "./ui.js";
import { icon } from "./icons.js";
import { usineNav } from "./dashboard.js";

const ROLE_LABEL = { pilote: "Pilote", concepteur: "Concepteur", ouvrier: "Ouvriers", relecteur: "Relecteurs", controle: "Contrôle" };
const GATE_LABEL = { check: "Vérification complète", smoke: "Smoke test", captures: "Captures", perimetre: "Périmètre" };
const nf = (n, d = 0) => Number(n).toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (x) => (x == null ? "—" : `${nf(x * 100)} %`);
/** Durée longue : « 13 h 12 min », « 47 min », « 32 s ». */
function fmtLong(ms) {
  if (ms == null || !isFinite(ms)) return "—";
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.round(ms / 1000)} s`;
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}
const fmtSec = (ms) => (ms == null ? "—" : ms < 1000 ? `${nf(ms)} ms` : `${nf(ms / 1000, ms < 10000 ? 1 : 0)} s`);
const C_OK = "#6fc79a", C_KO = "#d9475a", C_ACCENT = "#ff8997", C_BEIGE = "#d8bd92";

export function mountMetrics(root) {
  const since = h("span.sub");
  const body = h("div.metrics");
  const refresh = h("button.btn.small.ghost", { type: "button", title: "Actualiser", onclick: () => load() }, icon("refresh", 13), "Actualiser");
  root.append(h("div.dashboard",
    h("div.view-head", { style: { padding: "0 0 2px" } }, h("h2", "Factory"), usineNav("mesures"), since, h("span.spacer"), refresh),
    body));
  let timer = 0, dead = false, lastSig = "";

  async function load() {
    clearTimeout(timer);
    try {
      const m = await api.metrics();
      if (dead) return;
      const sig = JSON.stringify(m);
      if (sig !== lastSig) { lastSig = sig; render(m); }
    } catch (e) {
      if (dead) return;
      lastSig = "";
      fill(since, "");
      fill(body, h("div.unavailable",
        icon("gauge", 28),
        h("h3", isMissingRoute(e) ? "Mesures indisponibles" : "Mesures illisibles"),
        h("p", isMissingRoute(e) ? `Les mesures (temps d'inférence, débit, phases…) seront ${RESTART_HINT}.` : e.message),
        h("button.btn", { type: "button", onclick: () => load() }, "Réessayer")));
    }
    if (!dead) timer = setTimeout(load, 20_000);
  }

  function render(m) {
    const inf = m.inference.total;
    const r = m.runs;
    const hasInf = inf.requests > 0;
    fill(since, m.since ? `Mesuré depuis le ${fmtDateTime(m.since)} (${fmtAgo(m.since)})` : "");
    // Réussite au 1er essai : moyenne des types pondérée par leurs réussites.
    const types = Object.entries(r.byType);
    const okSum = types.reduce((a, [, x]) => a + (x.firstTryRate != null ? x.ok : 0), 0);
    const firstTry = okSum ? types.reduce((a, [, x]) => a + (x.firstTryRate ?? 0) * x.ok, 0) / okSum : store.state?.factory?.metrics?.firstTryRate ?? null;
    const par = r.wallHours ? r.workerHours / r.wallHours : null;
    const tile = (value, label, sub, cls = "") => h("div.stat" + (cls ? "." + cls : ""), { title: sub || "" },
      h("div.stat-value", value), h("div.stat-label", label), sub ? h("div.stat-sub", sub) : null);
    fill(body,
      h("div.stats.metrics-tiles",
        tile(hasInf ? fmtLong(inf.ms) : "—", "temps d'inférence", hasInf ? `${nf(inf.requests)} requêtes` : "pas encore mesuré", "accent"),
        tile(hasInf ? nf(inf.requests) : "—", "requêtes au modèle", inf.errors ? `dont ${nf(inf.errors)} en erreur` : "aucune erreur"),
        tile(hasInf ? fmtSec(inf.avgMs) : "—", "latence moyenne", "par requête, réflexion comprise"),
        tile(hasInf && inf.outputPerSec != null ? `${nf(inf.outputPerSec, 1)}` : "—", "jetons/s en sortie", "débit moyen de génération"),
        tile(hasInf ? pct(inf.cacheRate) : "—", "part de cache", "jetons d'entrée relus du cache"),
        tile(r.workerHours ? `${nf(r.workerHours, 1)} h` : "—", "heures-ouvrier", "somme des durées des runs"),
        tile(r.wallHours ? `${nf(r.wallHours, 1)} h` : "—", "heures réelles", "depuis le premier run"),
        tile(par != null ? `${nf(par, 2)} ×` : "—", "parallélisme moyen", "heures-ouvrier / heures réelles"),
        tile(firstTry != null ? pct(firstTry) : "—", "réussite au 1er essai", `${r.ok} réussis, ${r.ko} échoués sur ${r.total} runs`, firstTry != null && firstTry >= 0.6 ? "ok" : "")),
      h("div.metrics-grid",
        panel("Inférence par rôle", "temps passé à attendre le modèle", byRole(m.inference.byRole), "wide"),
        panel("Activité par jour", "runs réussis et échoués ; minutes de travail et d'inférence", byDay(r.byDay, m.inference.byDay), "wide"),
        panel("Durée médiane par phase", "d'un run, de l'entrée dans la phase à la suivante", phases(r.phases)),
        panel("Réussite par type", "runs réussis / échoués, 1er essai, durée médiane", byType(r.byType)),
        panel("Contrôles", "échecs sur exécutions, durée médiane", gates(r.gates)),
        panel("Tickets de travail", `${m.tickets.total} tickets (hors epics, architecture, tests humains)`, ticketsBlock(m.tickets))));
  }

  function panel(title, sub, content, cls = "") {
    return h("section.panel.mpanel" + (cls ? "." + cls : ""), h("div.mpanel-head", h("h3", title), h("span.muted.small", sub)), content);
  }

  /* ---------- Barres horizontales (une échelle, valeur en texte à droite) ---------- */

  function hbars(rows, { color = C_ACCENT, empty = "Rien à montrer pour l'instant." } = {}) {
    if (!rows.length) return h("div.empty", empty);
    const max = Math.max(...rows.map((x) => x.value), 1e-9);
    return h("div.hbars", rows.map((x) => h("div.hbar-row", { title: x.title || "" },
      h("span.hbar-label", x.label),
      h("span.hbar-track", x.parts
        ? x.parts.filter((p) => p.value > 0).map((p) => h("i.hbar-fill" + (p.cls ? "." + p.cls : ""), { style: { width: `${(p.value / max) * 100}%`, background: p.color }, title: p.title || "" }))
        : h("i.hbar-fill", { style: { width: `${Math.max(0.5, (x.value / max) * 100)}%`, background: x.color || color } })),
      h("span.hbar-value", x.display),
      x.sub ? h("span.hbar-sub", x.sub) : null)));
  }

  function byRole(roles) {
    const list = Object.entries(roles).filter(([, x]) => x.requests).sort((a, b) => b[1].ms - a[1].ms);
    if (!list.length) return h("div.empty.small", "Pas encore de mesure d'inférence : la factory mesure chaque appel au modèle depuis son dernier redémarrage.");
    return hbars(list.map(([k, x]) => ({
      label: extensions.roles[k]?.label || ROLE_LABEL[k] || k, value: x.ms, display: fmtLong(x.ms),
      sub: `${nf(x.requests)} req. · ${fmtSec(x.avgMs)} en moyenne · ${x.outputPerSec != null ? nf(x.outputPerSec, 1) : "—"} jetons/s · cache ${pct(x.cacheRate)}`,
      title: `${extensions.roles[k]?.label || ROLE_LABEL[k] || k} : ${fmtLong(x.ms)} d'inférence, ${nf(x.requests)} requêtes, ${fmtTokens(x.input)} jetons d'entrée, ${fmtTokens(x.output)} de sortie${x.errors ? `, ${x.errors} erreurs` : ""}`,
    })));
  }

  function phases(ph) {
    const rows = PHASES.filter((p) => ph[p]?.medianMs != null).map((p) => ({
      label: PHASE_LABELS[p] || p, value: ph[p].medianMs, display: fmtDur(ph[p].medianMs),
      sub: `total ${fmtLong(ph[p].totalMs)}`, color: C_BEIGE,
      title: `${PHASE_LABELS[p] || p} : médiane ${fmtDur(ph[p].medianMs)}, total ${fmtLong(ph[p].totalMs)}`,
    }));
    return hbars(rows, { empty: "Aucun run terminé." });
  }

  function byType(bt) {
    const cfg = store.config;
    const list = Object.entries(bt).sort((a, b) => (b[1].ok + b[1].ko) - (a[1].ok + a[1].ko));
    const rows = list.map(([k, x]) => ({
      label: typeLabel(cfg, k), value: x.ok + x.ko, display: `${x.ok} / ${x.ko}`,
      parts: [{ value: x.ok, color: C_OK, title: `${x.ok} réussis` }, { value: x.ko, color: C_KO, cls: "ko", title: `${x.ko} échoués` }],
      sub: `1er essai ${pct(x.firstTryRate)} · médiane ${x.medianMinutes != null ? `${nf(x.medianMinutes, 1)} min` : "—"}`,
      title: `${typeLabel(cfg, k)} : ${x.ok} réussis, ${x.ko} échoués`,
    }));
    return h("div", legend([["réussis", C_OK], ["échoués", C_KO, "ko"]]), hbars(rows, { empty: "Aucun run terminé." }));
  }

  function gates(gs) {
    const list = Object.entries(gs).sort((a, b) => b[1].fails / (b[1].runs || 1) - a[1].fails / (a[1].runs || 1));
    if (!list.length) return h("div.empty", "Aucun contrôle exécuté.");
    return h("div.hbars", list.map(([k, x]) => {
      const rate = x.runs ? x.fails / x.runs : 0;
      return h("div.hbar-row", { title: `${GATE_LABEL[k] || k} : ${x.fails} échec(s) sur ${x.runs} exécutions` },
        h("span.hbar-label", GATE_LABEL[k] || k),
        h("span.hbar-track", h("i.hbar-fill.ko", { style: { width: `${Math.max(rate * 100, x.fails ? 1 : 0)}%`, background: C_KO } })),
        h("span.hbar-value", `${nf(rate * 100)} %`),
        h("span.hbar-sub", `${x.fails} / ${x.runs} en échec · médiane ${fmtSec(x.medianMs)}`));
    }));
  }

  function ticketsBlock(t) {
    const cfg = store.config;
    const order = ["termine", "test_humain", "revue", "verification", "en_cours", "bloque", "pret", "brouillon", "abandonne"];
    const parts = order.filter((s) => t.byStatus[s]).map((s) => ({ n: t.byStatus[s], color: statusInfo(cfg, s).color }));
    return h("div",
      segBar(parts, t.total, { max: 60, title: order.filter((s) => t.byStatus[s]).map((s) => `${statusInfo(cfg, s).label} : ${t.byStatus[s]}`).join(" · ") }),
      h("div.status-legend.metrics-legend", order.filter((s) => t.byStatus[s]).map((s) =>
        h("span", h("i.st-dot", { style: { "--c": statusInfo(cfg, s).color } }), statusInfo(cfg, s).label, h("b", String(t.byStatus[s]))))));
  }

  function legend(items) {
    return h("div.mlegend", items.map(([label, color, cls]) => h("span", h("i.sw" + (cls ? "." + cls : ""), { style: { background: color } }), label)));
  }

  /* ---------- Par jour : deux graphiques superposés (même axe des jours, chacun sa propre échelle) ---------- */

  function byDay(runDays, infDays) {
    const days = [...new Set([...runDays.map((d) => d.day), ...infDays.map((d) => d.day)])].sort();
    if (!days.length) return h("div.empty", "Pas encore d'activité.");
    const runs = new Map(runDays.map((d) => [d.day, d]));
    const inf = new Map(infDays.map((d) => [d.day, d]));
    const W = 760, PADL = 40, PADR = 64, colW = (W - PADL - PADR) / days.length;
    const label = (d) => new Date(d + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "short", day: "numeric" });
    const tip = h("div.mtip", { hidden: true });
    const NS = "http://www.w3.org/2000/svg";
    const S = (tag, attrs = {}, ...kids) => {
      const el = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      for (const k of kids) if (k != null) el.append(typeof k === "string" ? document.createTextNode(k) : k);
      return el;
    };
    const niceMax = (v) => { const p = 10 ** Math.floor(Math.log10(Math.max(v, 1))); return Math.ceil(v / p) * p; };
    const axis = (svg, H, top, max, fmt) => {
      for (const f of [0, 0.5, 1]) {
        const y = top + H - f * H;
        svg.append(S("line", { x1: PADL, x2: W - PADR, y1: y, y2: y, class: f ? "grid" : "base" }));
        svg.append(S("text", { x: PADL - 6, y: y + 4, class: "tick", "text-anchor": "end" }, fmt(max * f)));
      }
    };
    const hover = (svg, H, top, info) => days.forEach((d, i) => {
      const x = PADL + i * colW;
      const hit = S("rect", { x, y: top, width: colW, height: H, class: "hit" });
      hit.addEventListener("mouseenter", (e) => { hit.classList.add("on"); show(e, d, info(d)); });
      hit.addEventListener("mousemove", (e) => move(e));
      hit.addEventListener("mouseleave", () => { hit.classList.remove("on"); tip.hidden = true; });
      svg.append(hit);
    });
    const wrap = h("div.mday");
    const show = (e, d, lines) => { fill(tip, h("strong", label(d)), lines.map((l) => h("div", l))); tip.hidden = false; move(e); };
    const move = (e) => {
      const r = wrap.getBoundingClientRect();
      tip.style.left = Math.min(e.clientX - r.left + 14, r.width - 200) + "px";
      tip.style.top = e.clientY - r.top + 12 + "px";
    };
    const dayLabels = (svg, y) => days.forEach((d, i) => svg.append(S("text", { x: PADL + i * colW + colW / 2, y, class: "tick", "text-anchor": "middle" }, label(d))));

    // 1. Runs réussis / échoués (barres empilées, 2 px d'écart entre les segments).
    const H1 = 120, T1 = 8;
    const maxRuns = niceMax(Math.max(1, ...days.map((d) => (runs.get(d)?.ok || 0) + (runs.get(d)?.ko || 0))));
    const svg1 = S("svg", { viewBox: `0 0 ${W} ${T1 + H1 + 22}`, class: "mchart", role: "img", "aria-label": "Runs réussis et échoués par jour" });
    svg1.append(S("defs", {}, S("pattern", { id: "hatch-ko", width: 5, height: 5, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" },
      S("rect", { width: 5, height: 5, fill: C_KO }), S("line", { x1: 0, y1: 0, x2: 0, y2: 5, stroke: "#00000055", "stroke-width": 2 }))));
    axis(svg1, H1, T1, maxRuns, (v) => nf(v));
    const bw = Math.min(26, colW * 0.5);
    days.forEach((d, i) => {
      const x = PADL + i * colW + (colW - bw) / 2;
      const ok = runs.get(d)?.ok || 0, ko = runs.get(d)?.ko || 0;
      const hOk = (ok / maxRuns) * H1, hKo = (ko / maxRuns) * H1;
      const base = T1 + H1;
      if (ok) svg1.append(S("rect", { x, y: base - hOk, width: bw, height: Math.max(hOk, 1), rx: 3, fill: C_OK }));
      if (ko) svg1.append(S("rect", { x, y: base - hOk - hKo, width: bw, height: Math.max(hKo - 2, 1), rx: 3, fill: "url(#hatch-ko)" }));
    });
    dayLabels(svg1, T1 + H1 + 16);
    hover(svg1, H1, T1, (d) => [`${runs.get(d)?.ok || 0} réussis, ${runs.get(d)?.ko || 0} échoués`, `${nf(runs.get(d)?.runMinutes || 0)} min de travail`,
      inf.get(d) ? `${fmtLong(inf.get(d).ms)} d'inférence · ${nf(inf.get(d).requests)} req.` : "inférence non mesurée"]);

    // 2. Minutes par jour : travail des ouvriers et inférence (même unité, une seule échelle).
    const H2 = 100, T2 = 8;
    const series = [
      { key: "travail", label: "travail des ouvriers", color: C_BEIGE, dash: "", val: (d) => runs.get(d)?.runMinutes ?? null },
      { key: "inference", label: "inférence", color: C_ACCENT, dash: "5 4", val: (d) => (inf.get(d) ? inf.get(d).ms / 60000 : null) },
    ].filter((s) => days.some((d) => s.val(d) != null));
    const maxMin = niceMax(Math.max(1, ...series.flatMap((s) => days.map((d) => s.val(d) ?? 0))));
    const svg2 = S("svg", { viewBox: `0 0 ${W} ${T2 + H2 + 22}`, class: "mchart", role: "img", "aria-label": "Minutes par jour" });
    axis(svg2, H2, T2, maxMin, (v) => `${nf(v)} min`);
    for (const s of series) {
      const pts = days.map((d, i) => [PADL + i * colW + colW / 2, s.val(d)]).filter(([, v]) => v != null).map(([x, v]) => [x, T2 + H2 - (v / maxMin) * H2]);
      svg2.append(S("polyline", { points: pts.map((p) => p.join(",")).join(" "), fill: "none", stroke: s.color, "stroke-width": 2, "stroke-dasharray": s.dash, "stroke-linejoin": "round" }));
      for (const [x, y] of pts) svg2.append(S("circle", { cx: x, cy: y, r: 4, fill: s.color, stroke: "#1e1718", "stroke-width": 2 }));
      const last = pts.at(-1);
      if (last) svg2.append(S("text", { x: last[0] + 10, y: last[1] + 4, class: "dlabel", fill: "currentColor" }, s.key === "travail" ? "travail" : "inférence"));
    }
    dayLabels(svg2, T2 + H2 + 16);
    hover(svg2, H2, T2, (d) => series.map((s) => `${s.label} : ${s.val(d) != null ? `${nf(s.val(d))} min` : "—"}`));

    fill(wrap,
      h("div.mday-title", h("span", "Runs par jour"), legend([["réussis", C_OK], ["échoués", C_KO, "ko"]])), svg1,
      h("div.mday-title", h("span", "Minutes par jour"), legend(series.map((s) => [s.label, s.color, s.dash ? "dash" : ""]))), svg2,
      tip);
    return wrap;
  }

  load();
  return {
    update() {},
    unmount() { dead = true; clearTimeout(timer); },
  };
}
