// Vue Conception : entretien avec le concepteur (conversation, formulaires de questions, demandes d'assets),
// document de conception (sections, jalons, ce qui manque), validation humaine.
import { api, store, fileUrl, isMissingRoute, RESTART_HINT } from "./api.js";
import { conversationComponent } from "./conversation.js";
import { h, clear, fill, md, toast, det, modal, confirmBox, lightbox, fmtDateTime, projectPhaseBadge, gatePill, IN_DESIGN, MS_STATUS, splitLines } from "./ui.js";
import { continueCard, cycleOf, openContinueModal } from "./continue.js";
import {
  cyclesOf, selectedCycle, setSelectedCycle, currentCycle, cycleName, cycleEtatPill, cycleProgress, ETAT,
} from "./cycles.js";
import { icon } from "./icons.js";
import { imageAttacher } from "./images.js";

const CATEGORIES = {
  modele_3d: "Modèle 3D", texture: "Texture", materiau: "Matériau", effet: "Effet", son: "Son", musique: "Musique",
  image_reference: "Image de référence", interface: "Interface", police: "Police", autre: "Autre",
};
const DECISIONS = [
  ["fichier", "J'envoie un fichier"],
  ["generer", "La factory le génère"],
  ["inutile", "Pas besoin"],
];
const DECISION_LABEL = Object.fromEntries(DECISIONS);
const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const nf = new Intl.NumberFormat("fr-FR");
const under = (dir, f) => (f.startsWith(dir + "/") ? f : `${dir}/${f}`);
const baseName = (p) => p.split("/").pop();

/* ---------- Recommandation → valeur de champ ---------- */

/** Options citées par la recommandation : celle par laquelle elle commence d'abord, puis celles qu'elle contient. */
function matchedOptions(options, reco) {
  const r = norm(reco);
  const opts = (options || []).filter((o) => norm(o));
  const starts = opts.filter((o) => r.startsWith(norm(o))).sort((a, b) => b.length - a.length);
  const inside = opts.filter((o) => r.includes(norm(o)) && !starts.includes(o)).sort((a, b) => r.indexOf(norm(a)) - r.indexOf(norm(b)));
  return [...starts, ...inside];
}

/** Valeur à mettre dans le champ pour « prendre la recommandation », ou undefined si elle ne correspond à rien. */
function recoValue(q) {
  const r = (q.recommande || "").trim();
  if (!r) return undefined;
  switch (q.type) {
    case "choix": return matchedOptions(q.options, r)[0];
    case "choix_multiple": { const m = matchedOptions(q.options, r); return m.length ? m : undefined; }
    case "oui_non": return /^oui\b/.test(norm(r)) ? true : /^non\b/.test(norm(r)) ? false : undefined;
    case "nombre": { const m = r.match(/-?\d+(?:[.,]\d+)?/); return m ? Number(m[0].replace(",", ".")) : undefined; }
    case "texte": return r;
    default: return undefined;
  }
}

const isEmpty = (v) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) || (typeof v === "number" && !isFinite(v));

const MILESTONE_ID_RE = /^[A-Za-z][\w-]{0,7}$/;

function startedMilestoneIds(c) {
  const s = new Set(c?.lockedMilestones || []);
  for (const m of store.state?.milestones || []) {
    if ((m.status && m.status !== "a_venir") || (m.total || 0) > 0) s.add(m.id);
  }
  return s;
}

function canInsertAfter(jalons, index, started) {
  return !jalons.slice(index + 1).some((x) => started.has(x.id));
}

function defaultAfterId(jalons, started) {
  if (!jalons.length) return null;
  const msMap = new Map((store.state?.milestones || []).map((m) => [m.id, m.status]));
  const active = jalons.findIndex((j) => msMap.get(j.id) === "en_cours" || msMap.get(j.id) === "test_humain");
  if (active >= 0 && canInsertAfter(jalons, active, started)) return jalons[active].id;
  for (let i = jalons.length - 1; i >= 0; i--) {
    if (started.has(jalons[i].id) && canInsertAfter(jalons, i, started)) return jalons[i].id;
  }
  return jalons.at(-1)?.id ?? null;
}

function suggestId(jalons, afterId) {
  const used = new Set(jalons.map((x) => x.id.toLowerCase()));
  if (!jalons.length) return "M1";
  if (afterId === null || afterId === "") {
    if (!used.has("m0")) return "M0";
    for (let code = 97; code <= 122; code++) {
      const cand = `M1${String.fromCharCode(code)}`;
      if (!used.has(cand.toLowerCase()) && MILESTONE_ID_RE.test(cand)) return cand;
    }
    for (let k = 2; ; k++) {
      const cand = `M0_${k}`;
      if (!used.has(cand.toLowerCase())) return cand;
    }
  }
  const pos = jalons.findIndex((x) => x.id === afterId);
  if (pos === jalons.length - 1) {
    const m = /^([A-Za-z]+)(\d+)$/.exec(afterId);
    if (m) {
      let n = Number(m[2]) + 1;
      for (;;) {
        const cand = `${m[1]}${n}`;
        if (!used.has(cand.toLowerCase()) && MILESTONE_ID_RE.test(cand)) return cand;
        n++;
      }
    }
  }
  const stripped = /^([A-Za-z]+\d+)[a-z]$/i.exec(afterId)?.[1] ?? afterId;
  for (let code = 98; code <= 122; code++) {
    const cand = `${stripped}${String.fromCharCode(code)}`;
    if (!used.has(cand.toLowerCase()) && MILESTONE_ID_RE.test(cand)) return cand;
  }
  const root = stripped.slice(0, 6);
  for (let k = 2; ; k++) {
    const cand = `${root}${k}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
}

/* ---------- Vue ---------- */

export function mountConception(root) {
  const openKeys = new Set();
  const sigs = {};
  const qDraft = { key: null, answers: {}, remarque: "" };
  const aDraft = new Map();         // id → { decision, fichiers, note } (assets touchés par l'humain)
  let uploading = 0;
  let conv = null, convId;
  let selected = null;               // section affichée
  const sectionCache = new Map();    // path → { chars, text }

  const head = h("div.toolbar.cc-toolbar");
  const frise = h("nav.cy-frise");
  const sheetBox = h("div.cc-sheet");
  const banner = h("div.cc-banner");
  const questionsBox = h("div.cc-block");
  const assetsBox = h("div.cc-block");
  const convBox = h("div.cc-conv");
  const composer = h("div.composer.cc-composer");
  const docBox = h("div.cc-doc-inner");
  root.append(h("div.conception-wrap", frise, h("div.conception",
    h("div.cc-main", head, h("div.cc-scroll", sheetBox, banner, questionsBox, assetsBox, convBox, composer)),
    h("aside.cc-doc", docBox))));

  const cv = () => store.state.conception;
  const phase = () => cv()?.phase ?? store.phase;
  const editable = () => IN_DESIGN.includes(phase());

  /** Ne re-rend une zone que si ses données ont changé (les saisies en cours survivent aux mises à jour). */
  function zone(name, data, fn, force = false) {
    const s = JSON.stringify(data);
    if (!force && sigs[name] === s) return;
    sigs[name] = s;
    fn();
  }

  function render() {
    const c = cv();
    if (!c) { fill(banner, h("div.empty", "Pas de conception pour ce projet.")); return; }
    // Cycle montré : celui du sélecteur global (« tous » → le cycle courant).
    const list = cyclesOf();
    const selN = selectedCycle(list);
    const cy = (selN === "tous" ? null : list.find((x) => x.n === selN)) ?? currentCycle(list);
    // Le cycle courant en conception ou en validation : formulaires, sections, validation. Sinon : fiche de lecture.
    const live = !!cy?.courant && IN_DESIGN.includes(c.phase);
    zone("frise", [list, selN, store.phase], () => renderFrise(list, cy, selN));
    zone("sheet", [cy, live, store.state.milestones, c.jalons, c.rejections?.length], () => fill(sheetBox, live ? null : cycleSheet(c, cy)));
    for (const el of [banner, questionsBox, assetsBox]) el.hidden = !live;
    convBox.hidden = composer.hidden = !cy?.courant;
    zone("head", [store.state.project?.name, c.phase, c.cycle, cy?.n, live], () => renderHead(cy, live));
    zone("banner", [c.phase, c.rejections, c.submittedAt, c.approvedAt, c.architectureTicket, c.cycle, c.cycles], renderBanner);
    zone("questions", [c.phase, c.questions?.askedAt ?? null], renderQuestions);
    zone("assets", [c.phase, c.assets], () => renderAssets());
    zone("composer", [editable(), c.phase], renderComposer);
    zone("doc", [c.phase, c.sections, c.jalons, c.problemes, c.references, c.fichiers, c.lockedMilestones, c.cycle, store.state.milestones], renderDoc);
    if (c.conversationId !== convId) mountConv(c.conversationId);
  }

  /* ----- En-tête ----- */

  function renderHead(cy, live) {
    const c = cv();
    const cyc = cycleOf(c);
    const prod = store.phase === "production";
    fill(head, h("h2", "Conception"), projectPhaseBadge(c.phase),
      cy ? h("span.badge.accent", icon("cycle", 12), `cycle ${cy.n}${cy.courant ? "" : " (passé)"}`) : null,
      h("span.muted", live
        ? cyc > 1 ? "Le concepteur prépare la suite du projet ; la production continue sur les jalons ouverts."
          : "Le concepteur t'interroge et écrit le document de conception section par section."
        : cy && !cy.courant ? "Cycle passé : consultation seule." : "Conception approuvée : consultation seule."),
      h("span.spacer"),
      prod ? h("button.btn.primary", { type: "button", onclick: openContinueModal, title: "Ouvrir un nouveau cycle de conception ; la production continue" },
        icon("plus", 14), `Nouveau cycle (${cyc + 1})`) : null);
  }

  /** Frise des cycles : 1 → 2 → … → ＋, synchronisée avec le sélecteur de la barre du haut. */
  function renderFrise(list, cy, selN) {
    const prod = store.phase === "production";
    const items = [];
    list.forEach((x, i) => {
      if (i) items.push(h("span.cy-arrow", icon("chevron", 14)));
      items.push(h("button.cy-step" + (cy?.n === x.n ? ".active" : "") + (x.courant ? ".courant" : "") + ".cy-" + x.etat, {
        type: "button", title: `${x.intent || ""} — ${ETAT[x.etat] || x.etat}`, onclick: () => setSelectedCycle(x.n),
      },
        h("span.cy-num", String(x.n)),
        h("span.cy-step-body", h("span.cy-step-title", cycleName(x)),
          h("span.cy-step-meta", cycleEtatPill(x.etat), cycleProgress(x.progress)))));
    });
    items.push(h("span.cy-arrow", icon("chevron", 14)));
    items.push(h("button.cy-step.add", {
      type: "button", disabled: !prod, onclick: openContinueModal,
      title: prod ? "Ouvrir un nouveau cycle de conception" : "Possible en production seulement : termine d'abord le cycle en cours",
    }, h("span.cy-num", icon("plus", 13)), h("span.cy-step-body", h("span.cy-step-title", "Nouveau cycle"),
      h("span.cy-step-meta.muted.small", prod ? "la production continue" : "en production seulement"))));
    fill(frise, h("div.cy-frise-track", items),
      selN === "tous" ? h("span.muted.small.cy-frise-hint", "Tous les cycles sont affichés ailleurs ; ici, le cycle courant.") : null);
  }

  /** Fiche de lecture d'un cycle (passé, en architecture ou en production). */
  function cycleSheet(c, cy) {
    if (!cy) return null;
    const ms = (store.state.milestones || []).filter((m) => cy.milestones.includes(m.id));
    const jal = new Map((c.jalons || []).map((j) => [j.id, j]));
    const started = startedMilestoneIds(c);
    const allJalons = c.jalons || [];
    const pct = cy.progress.total ? Math.round((cy.progress.done / cy.progress.total) * 100) : 0;
    return h("section.cy-sheet" + (cy.courant ? ".courant" : ""),
      h("div.cy-sheet-head",
        h("span.cy-num.big", String(cy.n)),
        h("div.cy-sheet-title",
          h("div.eyebrow", cy.n === 1 ? "Cycle 1 · création du projet" : `Cycle ${cy.n} · suite du projet`),
          h("h3", cy.intent || cycleName(cy))),
        h("span.spacer"), cycleEtatPill(cy.etat), cy.courant ? h("span.badge.accent", "cycle courant") : null),
      h("div.cy-sheet-facts",
        h("div", h("span.field-label", "Commencé"), h("span", cy.startedAt ? fmtDateTime(cy.startedAt) : "à la création du projet")),
        h("div", h("span.field-label", "Conception approuvée"), h("span", cy.approvedAt ? fmtDateTime(cy.approvedAt) : "pas encore")),
        h("div", h("span.field-label", "Architecture"), cy.architectureTicket
          ? h("a.link.mono", { href: "#/ticket/" + cy.architectureTicket }, cy.architectureTicket) : h("span.muted", "—")),
        h("div", h("span.field-label", "Avancement"), h("span", `${cy.progress.done} / ${cy.progress.total} tickets · ${pct} %`))),
      cycleProgress(cy.progress, { wide: true }),
      h("div.section-head", h("h3", "Jalons du cycle ", h("span.muted", String(ms.length))), h("span.spacer"),
        h("button.btn.small", { type: "button", onclick: () => openInsertMilestoneModal() }, icon("plus", 13), "Insérer un jalon"),
        h("a.btn.small.ghost", { href: "#/arbre", onclick: () => setSelectedCycle(cy.n) }, icon("tree", 13), "Dans l'arbre"),
        h("a.btn.small.ghost", { href: "#/tickets", onclick: () => setSelectedCycle(cy.n) }, icon("kanban", 13), `Tickets (${cy.tickets.length})`)),
      ms.length ? h("div.milestones", ms.map((m) => {
        const p = m.total ? Math.round((m.done / m.total) * 100) : 0;
        const j = jal.get(m.id);
        const idx = allJalons.findIndex((x) => x.id === m.id);
        const canAfter = idx >= 0 && canInsertAfter(allJalons, idx, started);
        return h("a.ms-row.ms-" + m.status, { href: `#/tickets?m=${encodeURIComponent(m.id)}` },
          h("div.ms-head", h("strong", m.id), h("span.ms-title", { title: m.title }, m.title), h("span.spacer"),
            canAfter ? h("button.btn.ghost.small.cc-jalon-after", {
              type: "button", title: `Insérer un nouveau jalon juste après ${m.id}`,
              onclick: (e) => { e.preventDefault(); e.stopPropagation(); openInsertMilestoneModal(m.id); },
            }, icon("plus", 12), "Après") : null,
            h("span.mono.muted.small", `${m.done}/${m.total}`), gatePill(m.status)),
          j?.objectif ? h("div.small.muted", j.objectif) : null,
          h("div.ms-bar", h("div.ms-fill", { style: { width: p + "%" } })));
      })) : h("div.empty", ["conception", "validation_conception"].includes(cy.etat) ? "Le concepteur proposera les jalons de ce cycle." : "Aucun jalon dans ce cycle."),
      cy.courant && store.phase === "production" ? continueCard() : null,
      cy.courant && c.rejections?.length ? rejectionsList(c) : null);
  }

  /* ----- Bandeau : validation, refus, lecture seule ----- */

  function rejectionsList(c, title = "Refus précédents") {
    if (!c.rejections.length) return null;
    return det("refus", openKeys, h("span", `${title} (${c.rejections.length})`),
      h("ol.cc-rejections", c.rejections.map((r) => h("li", r))));
  }

  function renderBanner() {
    const c = cv();
    if (c.phase === "validation_conception") {
      const note = h("textarea", { rows: "2", placeholder: "Note (facultative pour approuver, obligatoire pour refuser) : ce qui ne va pas, ce qu'il faut changer…" });
      const approve = h("button.btn.primary", { type: "button", onclick: () => decide("approve") }, "Approuver la conception");
      const reject = h("button.btn.danger", { type: "button", onclick: () => decide("reject") }, "Refuser");
      async function decide(kind) {
        const text = note.value.trim();
        if (kind === "reject" && !text) { toast("Pour refuser, dis ce qui ne va pas dans la note.", "error"); note.focus(); return; }
        if (kind === "approve" && !(await confirmBox("Approuver la conception",
          "La conception est commitée et le ticket d'architecture est créé : la factory passe à l'architecture.", "Approuver", "primary"))) return;
        approve.disabled = reject.disabled = true;
        try {
          const view = kind === "approve" ? await api.approveConception(text) : await api.rejectConception(text);
          toast(kind === "approve" ? "Conception approuvée : place à l'architecture" : "Conception refusée : la note part au concepteur", "ok");
          store.putConception(view);
        } catch (e) {
          toast(e.message, "error");
          approve.disabled = reject.disabled = false;
        }
      }
      fill(banner, cycleNote(c), h("section.cc-approval",
        h("div.cc-approval-head", h("strong", "La conception est prête à être relue"),
          c.submittedAt ? h("span.muted.small", `soumise le ${fmtDateTime(c.submittedAt)}`) : null),
        h("p.muted", "Relis les sections du document à droite, puis approuve-la ou refuse-la avec une note. Écrire au concepteur la repasse aussi en conception."),
        note,
        h("div.cc-actions", approve, reject),
        rejectionsList(c)));
      return;
    }
    if (c.phase === "conception") {
      fill(banner, cycleNote(c), c.rejections.length ? h("div.cc-info", rejectionsList(c, "Refus précédents, que le concepteur doit corriger")) : null);
      return;
    }
    fill(banner, h("div.note.cc-readonly",
      `Conception${cycleOf(c) > 1 ? ` du cycle ${cycleOf(c)}` : ""} approuvée${c.approvedAt ? ` le ${fmtDateTime(c.approvedAt)}` : ""}. `,
      c.phase === "architecture" ? "L'architecture est en cours. " : "Le projet est en production. ",
      c.architectureTicket ? ["Ticket d'architecture : ", h("a.link", { href: `#/ticket/${c.architectureTicket}` }, c.architectureTicket)] : null,
      c.rejections.length ? rejectionsList(c) : null),
      c.phase === "production" ? continueCard() : null);
  }

  /** Bandeau d'un cycle de suite : l'intention de l'humain et ce qui est figé. */
  function cycleNote(c) {
    const cyc = cycleOf(c);
    if (cyc < 2) return null;
    const cur = (c.cycles || []).find((x) => x.n === cyc);
    const locked = c.lockedMilestones || [];
    return h("div.note.cc-cycle-note",
      h("strong", `Cycle ${cyc} : suite du projet. `),
      cur?.intent ? ["Ton intention : « ", cur.intent, " ». "] : null,
      locked.length ? `Jalons figés (déjà commencés ou validés) : ${locked.join(", ")}. ` : "",
      "La production continue pendant ce temps.");
  }

  /* ----- Formulaire de questions ----- */

  function renderQuestions() {
    const c = cv();
    const q = c.questions;
    if (!q || c.phase !== "conception") { clear(questionsBox); return; }
    const key = String(q.askedAt);
    if (qDraft.key !== key) { qDraft.key = key; qDraft.answers = {}; qDraft.remarque = ""; }

    const remarque = h("textarea", { rows: "3", placeholder: "Remarque libre (facultative) : précision, idée, contrainte…", value: qDraft.remarque,
      oninput: (e) => { qDraft.remarque = e.target.value; } });
    const send = h("button.btn.primary", { type: "submit" }, "Envoyer les réponses");
    const form = h("form.cc-form", { onsubmit: (e) => { e.preventDefault(); submit(); } },
      q.items.map((item, i) => questionEl(item, i, key)),
      h("label.field", h("span.field-label", "Remarque"), remarque),
      h("div.cc-actions", send, h("span.muted.small", "Les questions laissées vides : le concepteur tranchera lui-même.")));

    async function submit() {
      const answers = {};
      for (const item of q.items) if (!isEmpty(qDraft.answers[item.id])) answers[item.id] = qDraft.answers[item.id];
      if (qDraft.remarque.trim()) answers._remarque = qDraft.remarque.trim();
      send.disabled = true;
      try {
        const view = await api.conceptionAnswers(answers);
        toast("Réponses envoyées au concepteur", "ok");
        qDraft.key = null;
        store.putConception(view);
      } catch (e) {
        toast(e.message, "error");
        send.disabled = false;
      }
    }

    fill(questionsBox, h("section.cc-questions",
      h("div.cc-q-head", h("span.badge.warn", "À toi de répondre"), h("strong", `${q.items.length} question${q.items.length > 1 ? "s" : ""} du concepteur`),
        h("span.spacer"), h("span.muted.small", fmtDateTime(q.askedAt))),
      q.intro ? md(q.intro, "cc-intro") : null,
      form));
  }

  function questionEl(q, i, key) {
    const name = `q-${key}-${q.id}`;
    const value = qDraft.answers[q.id];
    const set = (v) => { if (isEmpty(v)) delete qDraft.answers[q.id]; else qDraft.answers[q.id] = v; };
    const rerender = () => el.replaceWith(questionEl(q, i, key));
    let input;
    switch (q.type) {
      case "choix":
        input = h("div.cc-options", (q.options || []).map((o) => h("label.cc-option",
          h("input", { type: "radio", name, checked: value === o, onchange: () => set(o) }), " ", o)));
        break;
      case "choix_multiple":
        input = h("div.cc-options", (q.options || []).map((o) => h("label.cc-option",
          h("input", { type: "checkbox", checked: Array.isArray(value) && value.includes(o), onchange: (e) => {
            const cur = new Set(Array.isArray(qDraft.answers[q.id]) ? qDraft.answers[q.id] : []);
            e.target.checked ? cur.add(o) : cur.delete(o);
            set((q.options || []).filter((x) => cur.has(x)));
          } }), " ", o)));
        break;
      case "oui_non":
        input = h("div.cc-options.inline",
          h("label.cc-option", h("input", { type: "radio", name, checked: value === true, onchange: () => set(true) }), " Oui"),
          h("label.cc-option", h("input", { type: "radio", name, checked: value === false, onchange: () => set(false) }), " Non"));
        break;
      case "nombre":
        input = h("input.cc-number", { type: "number", step: "any", value: value ?? "",
          oninput: (e) => set(e.target.value === "" ? undefined : Number(e.target.value)) });
        break;
      default:
        input = h("textarea", { rows: "3", value: value ?? "", oninput: (e) => set(e.target.value.trim() ? e.target.value : undefined) });
    }
    const reco = recoValue(q);
    const el = h("fieldset.cc-q",
      h("legend", h("span.cc-q-num", String(i + 1)), q.question),
      q.aide ? h("div.hint", q.aide) : null,
      input,
      h("div.cc-q-foot",
        q.recommande ? h("div.cc-reco", h("span.cc-reco-label", "Recommandé : "), h("span", q.recommande)) : h("span"),
        h("span.spacer"),
        reco !== undefined ? h("button.btn.small", { type: "button", onclick: () => { set(reco); rerender(); } }, "Prendre la recommandation") : null,
        !isEmpty(value) ? h("button.btn.small.ghost", { type: "button", title: "Laisser le concepteur décider", onclick: () => { set(undefined); rerender(); } }, "Effacer") : null));
    return el;
  }

  /* ----- Demandes d'assets ----- */

  function assetState(a) {
    return aDraft.get(a.id) || { decision: a.decision, fichiers: a.fichiers, note: a.note || "" };
  }
  function touch(a) {
    if (!aDraft.has(a.id)) aDraft.set(a.id, { decision: a.decision, fichiers: [...a.fichiers], note: a.note || "" });
    return aDraft.get(a.id);
  }

  function renderAssets() {
    const c = cv();
    if (!c.assets.length) { clear(assetsBox); return; }
    const ro = !editable();
    for (const id of aDraft.keys()) if (!c.assets.some((a) => a.id === id)) aDraft.delete(id);
    const assets = [...c.assets].sort((a, b) => (a.decision === null ? 0 : 1) - (b.decision === null ? 0 : 1));
    const pending = c.assets.filter((a) => a.decision === null).length;
    const send = h("button.btn.primary", { type: "button", onclick: submit }, "Envoyer les réponses");
    const sendInfo = h("span.muted.small");
    const refreshSend = () => {
      send.disabled = !aDraft.size || uploading > 0;
      sendInfo.textContent = uploading ? "Envoi de fichiers en cours…" : aDraft.size ? `${aDraft.size} asset(s) modifié(s)` : "Choisis une réponse pour au moins un asset.";
    };

    async function submit() {
      const decisions = [...aDraft.entries()].map(([id, d]) => ({ id, decision: d.decision, fichiers: d.fichiers, note: d.note.trim() || null }));
      const missing = decisions.filter((d) => d.decision === "fichier" && !d.fichiers.length);
      if (missing.length) { toast(`Envoie d'abord un fichier pour : ${missing.map((d) => d.id).join(", ")}`, "error"); return; }
      send.disabled = true;
      try {
        const view = await api.conceptionAssets(decisions);
        aDraft.clear();
        toast("Réponses sur les assets envoyées", "ok");
        store.putConception(view);
        zone("assets", [view.phase, view.assets], () => renderAssets(), true);
      } catch (e) {
        toast(e.message, "error");
        refreshSend();
      }
    }

    fill(assetsBox, h("section.cc-assets" + (pending && !ro ? ".pending" : ""),
      h("div.cc-q-head",
        pending && !ro ? h("span.badge.warn", `${pending} en attente`) : null,
        h("strong", "Assets demandés par le concepteur"), h("span.spacer"),
        ro ? null : h("span.muted.small", "Fichier fourni, génération par la factory, ou rien du tout.")),
      h("div.cc-asset-list", assets.map((a) => assetCard(a, ro, () => { refreshSend(); }))),
      ro ? null : h("div.cc-actions", send, sendInfo)));
    refreshSend();
  }

  function assetCard(a, ro, onChange) {
    const st = assetState(a);
    const touched = aDraft.has(a.id);
    const rerender = () => { card.replaceWith(assetCard(a, ro, onChange)); onChange(); };

    const header = h("div.cc-asset-head",
      h("span.badge", CATEGORIES[a.categorie] || a.categorie),
      a.obligatoire ? h("span.badge.warn", "obligatoire") : h("span.badge", "facultatif"),
      h("span.mono.muted.small", a.id),
      h("span.spacer"),
      touched ? h("span.small.cc-touched", "modifié, pas encore envoyé")
        : a.decision ? h("span.small.ok-text", DECISION_LABEL[a.decision]) : h("span.small.warn-text", "en attente de ta réponse"));
    const info = [h("div.cc-asset-desc", a.description), a.usage ? h("div.muted.small", "Usage : ", a.usage) : null];

    // Lecture seule, ou déjà répondu et pas en cours de modification : vue compacte.
    if (ro || (!touched && a.decision !== null)) {
      const card = h("article.cc-asset", header, info, filesList(st.fichiers, null), st.note ? h("div.small.muted", "Note : ", st.note) : null,
        ro ? null : h("div", h("button.btn.small", { type: "button", onclick: () => { touch(a); card.replaceWith(assetCard(a, ro, onChange)); onChange(); } }, "Modifier ma réponse")));
      return card;
    }

    const choices = h("div.seg-group", DECISIONS.map(([id, label]) => h("button.seg-btn" + (st.decision === id ? ".active" : ""), {
      type: "button", onclick: () => { touch(a).decision = id; rerender(); },
    }, label)));

    let drop = null;
    if (st.decision === "fichier") {
      const input = h("input", { type: "file", multiple: true, hidden: true, onchange: (e) => { uploadFiles(e.target.files); e.target.value = ""; } });
      drop = h("label.cc-drop", input, h("span", "Glisse un ou plusieurs fichiers ici, ou clique pour choisir"));
      drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
      drop.addEventListener("dragleave", () => drop.classList.remove("over"));
      drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); uploadFiles(e.dataTransfer.files); });
    }

    async function uploadFiles(fileList) {
      const files = [...(fileList || [])];
      if (!files.length) return;
      const d = touch(a);
      uploading += files.length;
      onChange();
      status.textContent = `Envoi de ${files.length} fichier(s)…`;
      for (const f of files) {
        try {
          const { path } = await api.upload(f);
          d.fichiers.push(path);
        } catch (e) {
          toast(`${f.name} : ${e.message}`, "error");
        } finally {
          uploading--;
        }
      }
      rerender();
    }

    const status = h("span.muted.small");
    const note = h("input.cc-note", { type: "text", placeholder: "Note pour le concepteur (facultative) : style, contrainte, source…", value: st.note,
      oninput: (e) => { touch(a).note = e.target.value; onChange(); } });
    const remove = (p) => { const d = touch(a); d.fichiers = d.fichiers.filter((x) => x !== p); rerender(); };

    const card = h("article.cc-asset" + (a.decision === null ? ".pending" : "") + (touched ? ".touched" : ""),
      header, info, choices,
      drop, status,
      st.decision === "fichier" || st.fichiers.length ? filesList(st.fichiers, remove) : null,
      note);
    return card;
  }

  function filesList(paths, remove) {
    if (!paths?.length) return null;
    return h("div.cc-files", paths.map((p) => h("div.cc-file",
      IMAGE_RE.test(p) ? h("img.cc-file-thumb", { src: fileUrl(p), alt: baseName(p), loading: "lazy", onclick: () => lightbox(fileUrl(p)) }) : h("span.cc-file-icon", "▤"),
      h("a.mono.small", { href: fileUrl(p), target: "_blank", rel: "noopener noreferrer", title: p }, baseName(p)),
      remove ? h("button.btn.ghost.small", { type: "button", title: "Retirer", onclick: () => remove(p) }, "×") : null)));
  }

  /* ----- Conversation et messages ----- */

  function mountConv(cid) {
    conv?.destroy();
    conv = null;
    convId = cid;
    if (cid == null) {
      fill(convBox, h("div.empty", "Le concepteur démarre dès que le serveur de modèles répond…"));
      return;
    }
    conv = conversationComponent(cid, { agentLabel: "Concepteur" });
    fill(convBox, conv.el);
  }

  let concAtt = null;

  function renderComposer() {
    concAtt?.destroy();
    concAtt = null;
    if (!editable()) { clear(composer); composer.hidden = true; return; }
    composer.hidden = false;
    const validation = phase() === "validation_conception";
    const att = imageAttacher("conception", { recordLabel: "" });
    concAtt = att;
    const ta = h("textarea", { rows: "3", placeholder: validation
      ? "Écrire au concepteur repasse la conception en cours d'écriture — images/vidéos : 📎, 🎥, glisser-déposer ou Ctrl+V"
      : "Écrire au concepteur : précision, idée, changement d'avis… — images/vidéos : 📎, 🎥, glisser-déposer ou Ctrl+V" });
    const btn = h("button.btn.primary", { type: "button", onclick: send }, "Envoyer");
    let sending = false;
    async function send() {
      const text = ta.value.trim();
      const media = att.paths();
      if ((!text && !media.length) || sending) return;
      sending = true;
      btn.disabled = true;
      try {
        const assets = att.assets();
        const full = media.length
          ? `${text || "(voir les médias joints)"}\n\nMédias joints : ${media.join(", ")}` +
            (assets.length ? `\nDont assets du projet (assets_utilisateur/) : ${assets.join(", ")}` : "")
          : text;
        store.putConception(await api.conceptionMessage(full, media));
        ta.value = "";
        att.clear();
      } catch (e) {
        toast(e.message, "error");
      } finally {
        sending = false;
        btn.disabled = false;
        ta.focus();
      }
    }
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
    const row = h("div.composer.cc-composer-row", att.button, att.recordButton, ta, btn);
    att.bind(row);
    fill(composer, att.thumbs, row);
  }

  /* ----- Document de conception ----- */

  const viewer = h("div.cc-viewer");

  function renderDoc() {
    const c = cv();
    const done = c.sections.filter((s) => s.done).length;
    fill(docBox,
      h("section.cc-doc-block",
        h("div.section-head", h("h3", "Document de conception"), h("span.spacer"), h("span.muted.small", `${done} / ${c.sections.length} sections`)),
        h("div.ms-bar", h("div.ms-fill", { style: { width: (c.sections.length ? Math.round((done / c.sections.length) * 100) : 0) + "%" } })),
        h("ul.cc-sections", c.sections.map((s) => h("li",
          h("button.cc-section" + (selected === s.id ? ".active" : ""), { type: "button", onclick: () => select(s.id) },
            h("span.cc-dot." + (s.done ? "done" : s.chars ? "partial" : "missing"), { title: s.done ? "écrite" : s.chars ? "trop courte" : "pas écrite" }),
            h("span.cc-section-title", s.titre),
            h("span.muted.small.mono", s.chars ? `${nf.format(s.chars)} car.` : "—"))))),
        viewer),
      c.phase === "conception" ? h("section.cc-doc-block",
        h("h3", "Ce qui manque"),
        c.problemes.length
          ? h("ul.cc-problems", c.problemes.map((p) => h("li", p)))
          : h("div.muted.small", "Rien : le concepteur peut soumettre la conception.")) : null,
      jalonsBlock(c),
      h("section.cc-doc-block",
        h("h3", "Documents de référence ", h("span.muted", String(c.references.length))),
        c.references.length ? h("ul.cc-links", c.references.map((f) => {
          const p = under("docs/reference", f);
          return h("li", h("a.mono.small", { href: fileUrl(p), target: "_blank", rel: "noopener noreferrer" }, f));
        })) : h("div.muted.small", "Aucun document de référence.")),
      h("section.cc-doc-block",
        h("h3", "Fichiers fournis ", h("span.muted", String(c.fichiers.length))),
        c.fichiers.length ? filesList(c.fichiers.map((f) => under("assets_utilisateur", f)), null) : h("div.muted.small", "Aucun fichier envoyé.")));
    renderViewer();
  }

  function jalonsBlock(c) {
    const locked = new Set(c.lockedMilestones || []);
    const cyc = cycleOf(c);
    const gates = new Map((store.state.milestones || []).map((m) => [m.id, m.status]));
    const started = startedMilestoneIds(c);
    return h("section.cc-doc-block",
      h("div.section-head",
        h("h3", "Jalons ", h("span.muted", String(c.jalons.length)),
          cyc > 1 && locked.size ? h("span.muted", `· ${locked.size} figé${locked.size > 1 ? "s" : ""}`) : null),
        h("span.spacer"),
        h("button.btn.small", { type: "button", onclick: () => openInsertMilestoneModal() }, icon("plus", 13), "Nouveau jalon")),
      cyc > 1 && locked.size ? h("div.muted.small", "Les jalons figés sont déjà commencés ou validés : le concepteur ne peut plus les modifier, seulement ajouter la suite.") : null,
      c.jalons.length ? h("div.cc-jalons", c.jalons.map((j, idx) => {
        const isLocked = locked.has(j.id);
        const fresh = cyc > 1 && !isLocked && IN_DESIGN.includes(c.phase);
        const canAfter = canInsertAfter(c.jalons, idx, started);
        return h("div.cc-jalon" + (isLocked ? ".locked" : "") + (fresh ? ".fresh" : ""),
          h("div.ms-head", h("strong", j.id), h("span.ms-title", j.title), h("span.spacer"),
            isLocked ? h("span.badge.locked", icon("lock", 11), "figé") : fresh ? h("span.badge.accent", `cycle ${cyc}`) : null,
            gates.has(j.id) ? gatePill(gates.get(j.id)) : null,
            canAfter ? h("button.btn.ghost.small.cc-jalon-after", {
              type: "button", title: `Insérer un nouveau jalon juste après ${j.id}`,
              onclick: () => openInsertMilestoneModal(j.id),
            }, icon("plus", 12), "Après") : null),
          j.objectif ? h("div.small", j.objectif) : null,
          j.sortie?.length ? h("ul.cc-sortie", j.sortie.map((x) => h("li", x))) : h("div.small.warn-text", "Critères de sortie manquants"));
      })) : h("div.muted.small", "Pas encore de jalons."));
  }

  function openInsertMilestoneModal(preferredAfterId = undefined) {
    const c = cv();
    const jalons = c?.jalons || [];
    const started = startedMilestoneIds(c);
    const gates = new Map((store.state?.milestones || []).map((m) => [m.id, m.status]));

    const options = [];
    if (canInsertAfter(jalons, -1, started)) {
      options.push({ value: "", label: jalons.length ? "En début de liste (avant le 1er jalon)" : "Premier jalon" });
    }
    jalons.forEach((j, i) => {
      if (!canInsertAfter(jalons, i, started)) return;
      const st = gates.get(j.id);
      const stLabel = st && st !== "a_venir" ? ` (${MS_STATUS[st] || st})` : "";
      options.push({ value: j.id, label: `Après ${j.id} — ${j.title}${stLabel}` });
    });

    const preferredVal = preferredAfterId === undefined ? undefined : (preferredAfterId ?? "");
    const fallbackVal = defaultAfterId(jalons, started) ?? "";
    const initialAfter = preferredVal !== undefined && options.some((o) => o.value === preferredVal)
      ? preferredVal
      : options.some((o) => o.value === fallbackVal) ? fallbackVal : (options[0]?.value ?? "");

    let idTouched = false;
    let busy = false;
    const afterSel = h("select", options.map((o) => h("option", { value: o.value, selected: o.value === initialAfter }, o.label)));
    afterSel.value = initialAfter;
    const idIn = h("input.mono", { type: "text", maxlength: 8, placeholder: "ex. M1b", value: suggestId(jalons, initialAfter || null) });
    const titleIn = h("input", { type: "text", placeholder: "Ce que ce jalon livre (titre court)" });
    const objIn = h("textarea", { rows: "2", placeholder: "Ce qui sera jouable ou vérifiable à la fin de ce jalon (facultatif mais recommandé)" });
    const sortieIn = h("textarea", { rows: "4", placeholder: "Un critère de sortie vérifiable par ligne\nex. Le vaisseau décolle et se pose sans traverser le sol" });
    const preview = h("div.ms-insert-preview.small.muted");
    const errBox = h("div.form-error", { hidden: true });

    const showNotify = c?.phase === "production" || c?.phase === "conception";
    const notifyCb = h("input", { type: "checkbox", checked: true });
    const notifyLabel = c?.phase === "production"
      ? "Prévenir le pilote de ce nouveau jalon"
      : "Informer le concepteur de ce nouveau jalon";

    function updatePreview() {
      const afterVal = afterSel.value || null;
      const newId = idIn.value.trim() || "?";
      const pos = afterVal ? jalons.findIndex((x) => x.id === afterVal) + 1 : 0;
      const seq = [
        ...jalons.slice(0, pos).map((x) => h("span.mono", x.id)),
        h("span.badge.accent.mono.ms-insert-new", newId),
        ...jalons.slice(pos).map((x) => h("span.mono", x.id)),
      ];
      const spaced = [];
      seq.forEach((node, i) => { if (i) spaced.push(h("span.muted", " → ")); spaced.push(node); });
      fill(preview, h("span.muted", "Ordre : "), spaced);
    }

    afterSel.addEventListener("change", () => {
      if (!idTouched) idIn.value = suggestId(jalons, afterSel.value || null);
      updatePreview();
    });
    idIn.addEventListener("input", () => { idTouched = idIn.value.trim().length > 0; updatePreview(); });
    updatePreview();

    const showErr = (msg) => { errBox.textContent = msg; errBox.hidden = !msg; };

    modal({
      title: "Insérer un nouveau jalon",
      body: h("div.ticket-form",
        errBox,
        h("label.field", h("span.field-label", "Placer après"), afterSel, preview),
        h("div.grid2",
          h("label.field", h("span.field-label", "Identifiant *"), idIn, h("span.hint", "Lettre + 0 à 7 car. (M1b, M9…)")),
          h("label.field", h("span.field-label", "Titre *"), titleIn)),
        h("label.field", h("span.field-label", "Objectif"), objIn),
        h("label.field", h("span.field-label", "Critères de sortie"), sortieIn, h("span.hint", "Un critère par ligne.")),
        showNotify ? h("label.ms-insert-check", notifyCb, h("span", notifyLabel)) : null),
      actions: [
        { label: "Annuler", onClick: (close) => close() },
        {
          label: "Insérer le jalon",
          kind: "primary",
          onClick: async (close) => {
            if (busy) return;
            const id = idIn.value.trim();
            const title = titleIn.value.trim();
            if (!MILESTONE_ID_RE.test(id)) { showErr("Identifiant invalide (lettre suivie d'au plus 7 caractères alphanumériques, _ ou -)."); idIn.focus(); return; }
            if (jalons.some((x) => x.id.toLowerCase() === id.toLowerCase())) { showErr(`L'identifiant « ${id} » existe déjà.`); idIn.focus(); return; }
            if (!title) { showErr("Le titre est obligatoire."); titleIn.focus(); return; }
            showErr("");
            busy = true;
            try {
              const res = await api.insertMilestone({
                id,
                title,
                objectif: objIn.value.trim() || undefined,
                sortie: splitLines(sortieIn.value),
                afterId: afterSel.value || null,
                notify: showNotify ? notifyCb.checked : false,
              });
              if (res.conception) store.putConception(res.conception);
              if (store.state && Array.isArray(res.milestones)) {
                store.state.milestones = res.milestones;
                store.emit("state");
              }
              toast(`Jalon ${res.milestone.id} inséré`, "ok");
              close();
            } catch (e) {
              showErr(isMissingRoute(e) ? `L'insertion de jalon sera ${RESTART_HINT}.` : e.message);
              busy = false;
            }
          },
        },
      ],
    });
  }

  function select(id) {
    selected = selected === id ? null : id;
    renderDoc();
  }

  async function renderViewer() {
    const s = cv().sections.find((x) => x.id === selected);
    if (!s) { clear(viewer); viewer.hidden = true; return; }
    viewer.hidden = false;
    const top = h("div.cc-viewer-head", h("strong", s.titre), h("span.mono.muted.small", s.path), h("span.spacer"),
      h("button.btn.ghost.small", { type: "button", onclick: () => select(s.id) }, "Fermer"));
    if (!s.chars) { fill(viewer, top, h("div.empty", "Section pas encore écrite.")); return; }
    const cached = sectionCache.get(s.path);
    if (cached && cached.chars === s.chars) { fill(viewer, top, md(cached.text, "cc-section-md")); return; }
    fill(viewer, top, h("div.muted", "Chargement…"));
    try {
      const text = await api.fileText(s.path);
      sectionCache.set(s.path, { chars: s.chars, text });
      if (selected === s.id) fill(viewer, top, md(text, "cc-section-md"));
    } catch (e) {
      if (selected === s.id) fill(viewer, top, h("div.error-box", e.message));
    }
  }

  render();
  return {
    update(kind) { if (kind === "state" || kind === "cycle") render(); },
    unmount() { concAtt?.destroy(); conv?.destroy(); },
  };
}
