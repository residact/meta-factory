import { extensions } from "./plugins.js";
// Vue Personnel : modèle et niveau de réflexion de chaque rôle, limites (contexte, réponse, résumé du pilote,
// parallélisme, tentatives, délais), consommation de jetons. GET/PUT /api/staff ; PUT n'envoie que ce qui change.
import { providerPanel, providerTabs } from "./providers.js";
import { api, isMissingRoute, RESTART_HINT } from "./api.js";
import { h, fill, toast, fmtTokens, statTile, sectionLabel } from "./ui.js";
import { icon } from "./icons.js";
import { mountTelegram } from "./telegram.js";

const THINKING = [
  ["off", "off", "Pas de réflexion"], ["minimal", "min", "Minimale"], ["low", "low", "Faible"],
  ["medium", "med", "Moyenne"], ["high", "high", "Élevée"], ["xhigh", "xhigh", "Très élevée"],
];
const defaults = {
  doctor: { label: "Factory Doctor", desc: "Analyse les tickets et propose des améliorations sans modifier la factory.", now: true },
  pilote: { label: "Pilote", desc: "Découpe les jalons en tickets, répond à tes messages, traite les refus et les tests humains.", now: true },
  concepteur: { label: "Concepteur", desc: "Mène l'entretien de conception et écrit le document de conception, cycle après cycle.", now: true },
  ouvrier: { label: "Ouvrier", desc: "Réalise un ticket dans son worktree : code, tests, captures. Plusieurs travaillent en parallèle.", now: false },
  relecteur: { label: "Relecteur", desc: "Relit chaque run : périmètre, interfaces, tests, captures, performance.", now: false },
};
const LIMITS = [
  // clé, libellé, unité, aide
  ["contextWindow", "Fenêtre de contexte", "jetons", "Taille maximale d'une conversation pour le modèle servi."],
  ["maxTokens", "Jetons de réponse max", "jetons", "Longueur maximale d'une réponse. Doit rester ≤ la moitié de la fenêtre."],
  ["pilotCompactAt", "Résumé du pilote à", "jetons", "Au-delà, le pilote résume sa conversation pour ne jamais saturer."],
];
const FACTORY = [
  ["parallel", "Ouvriers en parallèle", "ouvriers", "1 à 8"],
  ["maxLlmConcurrency", "Concurrence LLM", "requêtes", "1 à 16 requêtes simultanées vers le serveur de modèles (évite de saturer la VRAM)."],
  ["maxAttempts", "Tentatives par ticket", "essais", "Au-delà, le ticket passe « bloqué »."],
  ["workerTimeoutMin", "Délai d'un ouvrier", "min", "Temps maximum d'un passage d'ouvrier."],
  ["reviewerTimeoutMin", "Délai d'un relecteur", "min", "Temps maximum d'une relecture."],
];
const NUM_KEYS = [...LIMITS, ...FACTORY].map((x) => x[0]);

export function mountStaff(root, initialTab) {
  const ROLES = { ...defaults, ...extensions.roles };
  let tab = initialTab === "provider" ? "providers" : "roles";
  let staff = null;        // dernière réponse du serveur
  let draft = null;        // { roles: { role: { model, thinking } }, ...nombres }
  let custom = new Set();  // rôles en saisie libre de modèle
  let serverError = null;  // message de la dernière erreur d'enregistrement
  let saving = false, alive = true;
  const parts = {};
  const fieldRefs = new Map();  // clé → { wrap, hint, help }
  const cardRefs = new Map();   // rôle → { card, badge }
  const box = h("div.staff");
  const tgBox = h("div.staff.staff-tg");
  root.append(box, tgBox);
  const telegram = mountTelegram(tgBox);

  const snapshot = (s) => ({
    additions: {},
    roles: Object.fromEntries(s.roles.map((r) => [r.role, { provider: r.provider ?? "local", model: r.model, thinking: r.thinking, maxTokens: r.maxTokensOwn ?? null }])),
    ...Object.fromEntries(NUM_KEYS.map((k) => [k, s[k]])),
  });

  async function load(quiet = false) {
    try {
      const s = await api.staff();
      if (!alive) return;
      staff = s;
      if (!draft || !Object.keys(diff()).length) { draft = snapshot(s); custom = new Set(); }
      render();
    } catch (e) {
      if (!alive) return;
      if (quiet && staff) return;
      fill(box, isMissingRoute(e)
        ? h("div.unavailable", icon("users", 30),
          h("h2", "Gestion du personnel indisponible"),
          h("p", `Cette fenêtre est ${RESTART_HINT} : le serveur en cours ne connaît pas encore la route /api/staff.`),
          h("p.muted.small", "Les agents continuent de travailler avec leur configuration actuelle."),
          h("button.btn", { type: "button", onclick: () => load() }, icon("refresh", 14), "Réessayer"))
        : h("div.unavailable", icon("server", 30), h("h2", "Impossible de lire le personnel"), h("p", e.message),
          h("button.btn", { type: "button", onclick: () => load() }, icon("refresh", 14), "Réessayer")));
    }
  }

  /** Ce qui a changé par rapport au serveur, au format attendu par PUT /api/staff. */
  function diff() {
    if (!staff || !draft) return {};
    const out = {};
    const base = snapshot(staff);
    if (Object.keys(draft.additions).length) out.providers = draft.additions;
    for (const [role, v] of Object.entries(draft.roles)) {
      const o = base.roles[role] || {};
      const ch = {};
      if (v.provider !== o.provider) ch.provider = v.provider;
      if (v.model.trim() !== o.model) ch.model = v.model.trim();
      if (v.thinking !== o.thinking) ch.thinking = v.thinking;
      if ((v.maxTokens ?? null) !== (o.maxTokens ?? null) && !Number.isNaN(v.maxTokens)) ch.maxTokens = v.maxTokens ?? null;
      if (Object.keys(ch).length) (out.roles ??= {})[role] = ch;
    }
    for (const k of NUM_KEYS) if (draft[k] !== base[k] && draft[k] !== null && draft[k] !== undefined) out[k] = draft[k];
    return out;
  }

  /** Avertissements calculés localement (le serveur reste juge : il valide tout avant d'appliquer). */
  function hints() {
    const w = {};
    const cw = draft.contextWindow, mt = draft.maxTokens, pc = draft.pilotCompactAt;
    for (const k of NUM_KEYS) if (draft[k] != null && (!Number.isInteger(draft[k]) || draft[k] < 1)) w[k] = "Entier positif attendu.";
    if (Number.isInteger(cw) && Number.isInteger(mt) && mt * 2 > cw) w.maxTokens = `maxTokens × 2 (${fmtTokens(mt * 2)}) dépasse la fenêtre (${fmtTokens(cw)}).`;
    if (Number.isInteger(cw) && Number.isInteger(pc) && Number.isInteger(mt) && pc > cw - mt) w.pilotCompactAt = "Le résumé doit se déclencher avant la réserve de réponse.";
    if (Number.isInteger(draft.parallel) && (draft.parallel < 1 || draft.parallel > 8)) w.parallel = "Entre 1 et 8.";
    if (Number.isInteger(draft.maxLlmConcurrency) && (draft.maxLlmConcurrency < 1 || draft.maxLlmConcurrency > 16)) w.maxLlmConcurrency = "Entre 1 et 16.";
    for (const [role, v] of Object.entries(draft.roles)) {
      const m = v.maxTokens;
      if (m == null) continue;
      if (!Number.isInteger(m) || m < 1024 || m > 262144) w[`role:${role}`] = "Entre 1 024 et 262 144 jetons.";
      else if (Number.isInteger(cw) && m * 2 > cw) w[`role:${role}`] = `× 2 (${fmtTokens(m * 2)}) dépasse la fenêtre (${fmtTokens(cw)}).`;
    }
    return w;
  }

  function providers() {
    return [...(staff.providers ?? [{ id: "local", endpoint: staff.endpoint, models: staff.available, ok: staff.modelOk }]),
      ...Object.entries(draft.additions).map(([id, value]) => ({ id, ...value, models: [] }))];
  }

  function render() {
    if (!staff) return;
    const ch = diff();
    const w = hints();
    const scroll = root.scrollTop;
    fieldRefs.clear();
    cardRefs.clear();
    parts.head = h("div.staff-head");
    parts.err = h("div");
    parts.meter = h("div.ctx-meter");
    tgBox.hidden = tab === "providers";
    const top = h("div.staff-top", parts.head, parts.err);
    if (tab === "providers") {
      fill(box, top, providerPanel({
        providers: providers(), roles: draft.roles, labels: ROLES,
        change(role, patch, rebuild = true) {
          Object.assign(draft.roles[role], patch);
          custom.delete(role);
          if (rebuild) render(); else live();
        },
        refresh: () => load(),
        add(id, endpoint, type) {
          draft.additions[id] = { endpoint, type };
          render();
        },
      }));
      live();
      root.scrollTop = scroll;
      return;
    }
    fill(box, top,
      h("div.note", "Chaque fiche indique quand les réglages prennent effet. La factory enregistre les réglages dans le manifeste et crée un commit."),
      h("div.roles", staff.roles.map(({ role }) => roleCard(role, ch))),
      h("div.limits",
        h("section.panel", sectionLabel("Limites du modèle", "Tous les rôles"), parts.meter,
          h("div.limit-grid", LIMITS.map((x) => numField(x, ch, w)),
            h("div.field", h("span.field-label", "Mémoire gardée après résumé"),
              h("div.static.mono", fmtTokens(staff.keepRecentTokens), h("span.muted", " jetons (lecture seule)"))))),
        h("section.panel", sectionLabel("Factory"),
          h("div.limit-grid", FACTORY.map((x) => numField(x, ch, w))),
          staff.specialites?.length ? h("div.field", h("span.field-label", "Réflexion par type de ticket (ouvriers)"),
            h("div.spec-list", staff.specialites.map((s) => h("span.tag", s.type, h("b", s.thinking))))) : null,
          staff.reviewers?.length ? h("div.field", h("span.field-label", "Relecteurs actifs"),
            h("div.spec-list", staff.reviewers.map((r) => h("span.tag", { title: r.id }, r.label)))) : null)));
    live();
    root.scrollTop = scroll;
  }

  /** Mise à jour sans recréer les champs (sinon une saisie en cours, ou un clic sur Enregistrer, se perdrait). */
  function live() {
    const ch = diff();
    const w = hints();
    const nChanges = Object.keys(ch.roles || {}).length + Object.keys(ch).filter((k) => k !== "roles").length;
    fill(parts.err, serverError ? h("div.error-box", h("strong", "Refusé par la factory : "), serverError) : null);
    fill(parts.meter, ...contextMeter());
    for (const [key, ref] of fieldRefs) {
      const dirty = key in ch;
      ref.wrap.classList.toggle("dirty", dirty);
      ref.wrap.classList.toggle("bad", !!w[key]);
      ref.hint.className = w[key] ? "field-err" : "hint";
      ref.hint.textContent = w[key] || ref.help + (dirty ? ` (actuel : ${staff[key]})` : "");
    }
    for (const [role, ref] of cardRefs) {
      const dirty = !!ch.roles?.[role];
      ref.card.classList.toggle("dirty", dirty);
      ref.badge.hidden = !dirty;
      const bad = w[`role:${role}`];
      const own = draft.roles[role]?.maxTokens;
      ref.mtWrap.classList.toggle("bad", !!bad);
      ref.mtWrap.classList.toggle("dirty", !!ch.roles?.[role] && "maxTokens" in ch.roles[role]);
      ref.mtInput.placeholder = `global (${fmtTokens(draft.maxTokens)})`;
      ref.mtReset.hidden = own == null;
      ref.mtHint.className = bad ? "field-err" : "hint";
      ref.mtHint.textContent = bad || (own == null ? `Suit la limite globale (${fmtTokens(draft.maxTokens)}).` : `Propre à ce rôle ; la limite globale reste ${fmtTokens(draft.maxTokens)}.`);
    }
    fill(parts.head,
        h("h2", "Personnel"),
        providerTabs(tab, next => { location.hash = next === "providers" ? "#/personnel/provider" : "#/personnel"; }),
        h("span.server-chip" + (staff.modelOk ? ".ok" : ""), { title: staff.modelOk ? "Serveur de modèles joignable" : "Serveur de modèles injoignable" },
          h("span.dot"), icon("server", 13), h("span.mono", staff.endpoint || "—"),
          staff.vision ? h("span.badge", "vision") : null),
        h("span.muted.small", `${staff.available.length} modèle${staff.available.length > 1 ? "s" : ""} servi${staff.available.length > 1 ? "s" : ""}`),
        h("span.spacer"),
        nChanges ? h("span.small.beige", `${nChanges} modification${nChanges > 1 ? "s" : ""} non enregistrée${nChanges > 1 ? "s" : ""}`) : h("span.muted.small", "À jour"),
        h("button.btn.ghost", { type: "button", disabled: !nChanges || saving, onclick: reset }, "Annuler"),
        h("button.btn.primary", { type: "button", disabled: !nChanges || saving, onclick: save }, icon("save", 14), saving ? "Enregistrement…" : "Enregistrer"));
  }

  function roleCard(role, ch) {
    const def = ROLES[role] ?? { label: role, desc: "", now: false };
    const r = staff.roles.find((x) => x.role === role);
    if (!r) return null;
    const d = draft.roles[role];
    const dirty = !!ch.roles?.[role];
    const available = providers().find(p => p.id === d.provider)?.models ?? [];
    const models = [...available];
    if (r.model && !models.includes(r.model)) models.push(r.model);
    const isCustom = custom.has(role) || (d.model && !models.includes(d.model));
    const sel = h("select", {
      value: isCustom ? "__autre" : d.model,
      onchange: (e) => {
        if (e.target.value === "__autre") { custom.add(role); render(); box.querySelector(`input[data-model="${role}"]`)?.focus(); return; }
        custom.delete(role); d.model = e.target.value; render();
      },
    },
      models.map((m) => h("option", { value: m }, m + (available.includes(m) ? "" : " (non servi)"))),
      h("option", { value: "__autre" }, "Autre (saisie libre)…"));
    const free = isCustom ? h("input", { type: "text", value: d.model, placeholder: "nom du modèle", "data-model": role,
      oninput: (e) => { d.model = e.target.value.trim(); live(); } }) : null;
    const usage = staff.usage?.[role] ?? (["ouvrier", "relecteur"].includes(role) ? staff.usage?.ouvriers : null);
    const shared = role === "ouvrier" || role === "relecteur";
    const badge = h("span.badge.accent", { hidden: !dirty }, "modifié");
    // Jetons de réponse propres au rôle (vide = limite globale).
    const mtInput = h("input", { type: "number", min: "1024", max: "262144", step: "1024", value: d.maxTokens ?? "",
      placeholder: `global (${fmtTokens(draft.maxTokens)})`,
      oninput: (e) => { const v = e.target.value.trim(); d.maxTokens = v === "" ? null : Number(v); live(); } });
    const mtReset = h("button.icon-btn.small", { type: "button", title: "Revenir à la limite globale", hidden: d.maxTokens == null,
      onclick: () => { d.maxTokens = null; mtInput.value = ""; live(); } }, icon("x", 14));
    const mtHint = h("span.hint");
    const mtWrap = h("div.field.role-mt", h("span.field-label", "Jetons de réponse max"), h("div.unit-input", mtInput, h("span", "jetons"), mtReset), mtHint);
    const card = h("article.role-card" + (dirty ? ".dirty" : ""),
      h("div.role-top", h("span.avatar." + role, def.label[0]),
        h("div", h("div.role-name", def.label), h("div.role-apply" + (def.now ? ".now" : ""), def.now ? "appliqué tout de suite" : "à sa prochaine tâche")),
        h("span.spacer"), badge),
      h("div.role-desc", def.desc),
      h("div.model-select", h("span.field-label", "Modèle · " + d.provider), sel, free,
        d.model && !available.includes(d.model) ? h("span.small.warn-text", `« ${d.model} » n'est pas annoncé par le serveur de modèles.`) : null),
      h("div.field", h("span.field-label", "Réflexion"),
        h("div.think", THINKING.map(([v, short, long]) => h("button" + (d.thinking === v ? ".active" : ""), {
          type: "button", title: long, onclick: () => { d.thinking = v; render(); },
        }, short)))),
      mtWrap,
      h("div.role-stats",
        statTile(String(r.conversations ?? 0), "conversations"),
        statTile(fmtTokens(usage?.input ?? 0), shared ? "entrée*" : "entrée"),
        statTile(fmtTokens(usage?.output ?? 0), shared ? "sortie*" : "sortie")),
      shared ? h("div.muted.small", `* ouvriers et relecteurs ensemble${staff.usage?.runs != null ? `, sur ${staff.usage.runs} run${staff.usage.runs > 1 ? "s" : ""}` : ""}`) : null);
    cardRefs.set(role, { card, badge, mtInput, mtReset, mtHint, mtWrap });
    return card;
  }

  function numField([key, label, unit, help]) {
    const input = h("input", { type: "number", min: "1", step: "1", value: draft[key] ?? "",
      oninput: (e) => { const v = e.target.value.trim(); draft[key] = v === "" ? staff[key] : Number(v); live(); } });
    const hint = h("span.hint", help);
    const wrap = h("label.field", h("span.field-label", label), h("div.unit-input", input, h("span", unit)), hint);
    fieldRefs.set(key, { wrap, hint, help });
    return wrap;
  }

  /** Barre de contexte : réserve de réponse (hachurée), seuil de résumé du pilote (jaune), mémoire gardée. */
  function contextMeter() {
    const cw = Math.max(1, draft.contextWindow || staff.contextWindow || 1);
    const mt = Math.max(0, draft.maxTokens || 0), pc = Math.max(0, draft.pilotCompactAt || 0);
    const keep = Math.max(0, staff.keepRecentTokens || 0);
    const pct = (v) => `${Math.max(0, Math.min(100, (v / cw) * 100))}%`;
    const reserveAt = Math.max(0, cw - mt);
    return [
      h("div.ctx-big", h("b", fmtTokens(cw)), h("span.muted", "jetons de contexte"), h("span.spacer"),
        h("span.small.beige", `résumé à ${Math.round((pc / cw) * 100)} %`)),
      h("div.ctx-track",
        h("div.ctx-bar",
          h("div.ctx-keep", { style: { left: "0", width: pct(keep) }, title: `Mémoire gardée après résumé : ${fmtTokens(keep)}` }),
          h("div.ctx-reserve", { style: { left: pct(reserveAt) }, title: `Réserve de réponse : ${fmtTokens(mt)}` })),
        h("div.ctx-mark.compact", { style: { left: pct(pc) } }),
        h("div.ctx-label.compact", { style: { left: pct(pc) } }, `Résumé à ${fmtTokens(pc)}`),
        h("div.ctx-mark.reserve", { style: { left: pct(reserveAt) } }),
        h("div.ctx-label.reserve", { style: { left: pct(reserveAt) } }, `Réserve à ${fmtTokens(reserveAt)}`)),
      h("p.ctx-help", "Le pilote résume sa conversation dès ", h("b", fmtTokens(pc)), " jetons et garde les ", h("b", fmtTokens(keep)),
        " derniers ; ", h("b", fmtTokens(mt)), " jetons restent réservés à chaque réponse. Ainsi sa conversation ne sature jamais.")];
  }

  function reset() {
    draft = snapshot(staff);
    custom = new Set();
    serverError = null;
    render();
  }

  async function save() {
    const patch = diff();
    if (!Object.keys(patch).length || saving) return;
    for (const [role, config] of Object.entries(draft.roles)) {
      if (!config.model.trim()) { serverError = "Modèle obligatoire pour le rôle " + role; live(); return; }
    }
    saving = true;
    serverError = null;
    live();
    try {
      const s = await api.putStaff(patch);
      staff = s;
      draft = snapshot(s);
      custom = new Set();
      toast("Personnel enregistré", "ok");
      saving = false;
      if (alive) render();
    } catch (e) {
      serverError = isMissingRoute(e) ? `l'enregistrement sera ${RESTART_HINT}.` : e.message;
      toast(`Personnel non enregistré : ${serverError}`, "error");
      saving = false;
      if (alive) live();
    }
  }

  // Rafraîchit la consommation de jetons tant que rien n'est en cours de modification.
  const timer = setInterval(() => {
    if (!staff || saving || Object.keys(diff()).length || box.contains(document.activeElement)) return;
    load(true);
  }, 20_000);

  fill(box, h("div.boot", "Chargement du personnel…"));
  load();
  return {
    selectTab(name) {
      tab = name === "provider" ? "providers" : "roles";
      render();
      root.scrollTop = 0;
    },
    unmount() { alive = false; clearInterval(timer); telegram.unmount(); },
  };
}
