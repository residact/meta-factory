// Validation d'un jalon : état de sa fiche de test, ce qui bloque, bouton « Valider le jalon » (arbre, ticket).
// La route POST /api/milestones/:id/valider valide le ticket de test et les validations humaines qu'il englobe.
import { api, isMissingRoute, RESTART_HINT } from "./api.js";
import { h, toast, modal } from "./ui.js";
import { icon } from "./icons.js";

const pl = (n, w) => `${n} ${w}${n > 1 ? "s" : ""}`;

/** Une ligne d'état de la fiche : en préparation, à compléter (points sans scénario), complète + résumé auto. */
export function sheetState(v) {
  if (!v) return null;
  if (v.generating) {
    return h("div.jv-state.prep", icon("clock", 13), h("span", h("b", "Génération en cours"), " : exécution des tests unitaires, vidéos et pré-remplissage…"));
  }
  const ac = v.autoCheck;
  const acNote = ac ? [
    ac.unitTests?.checked ? `tests ${ac.unitTests.ok ? "OK" : "KO"}` : null,
    ac.videos?.length ? `${pl(ac.videos.length, "vidéo")}` : null,
  ].filter(Boolean).join(" · ") : "";
  if (!v.sheet) {
    return h("div.jv-state.prep", icon("clock", 13),
      h("span", h("b", "Fiche en préparation"), ` : le pilote rédige les scénarios à jouer${acNote ? ` (${acNote})` : ""}.`));
  }
  if (v.missing?.length) {
    return h("div.jv-state.todo", icon("alert", 13),
      h("span", h("b", "Fiche à compléter"), ` : sans scénario pour ${v.missing.join(", ")} (le pilote la met à jour).`));
  }
  const sum = v.prefill?.summary;
  const autoSum = sum && (sum.autoOk || sum.autoKo)
    ? ` · pré-vérifiés : ${sum.autoOk} OK${sum.autoKo ? `, ${sum.autoKo} KO` : ""}, ${sum.manual} humain`
    : "";
  return h("div.jv-state.ok", icon("check", 13),
    h("span", h("b", "Fiche complète"), ` : ${pl(v.sheet.scenarios, "scénario")}, ${pl(v.criteres, "critère")}, ${pl(v.livres, "ticket livré")}${autoSum}.`));
}

/** Bouton « Générer la fiche de test » / « Régénérer / auto-vérifier » sur un jalon fini. */
export function generateSheetButton(ms, { small = false, label = null, className = "primary", onDone = null } = {}) {
  let busy = Boolean(ms.generating || ms.validation?.generating);
  const btn = h(`button.btn.${className}` + (small ? ".small" : ""), {
    type: "button",
    disabled: busy,
    title: `Générer et pré-remplir la fiche de test de ${ms.id} (tests unitaires + vidéos)`,
    onclick: async (e) => {
      e.stopPropagation();
      if (busy) return;
      busy = true;
      btn.disabled = true;
      btn.textContent = "Génération…";
      try {
        const res = await api.genererFicheJalon(ms.id);
        toast(`Fiche de test ${ms.id} générée (${res.ticketId || ""})`, "ok");
        onDone?.(res);
      } catch (err) {
        toast(isMissingRoute(err) ? `La génération de fiche sera ${RESTART_HINT}.` : err.message, "error");
        btn.disabled = false;
        btn.textContent = label || "Générer la fiche de test";
        busy = false;
      }
    },
  }, icon("play", small ? 12 : 13), busy ? "Génération…" : (label || "Générer la fiche de test"));
  return btn;
}

/** Bloc complet pour un jalon terminé ou en test humain : génération à la demande, état de la fiche, bouton Valider. */
export function validationBlock(ms, { showTicket = true } = {}) {
  const v = ms.validation;
  if (!v && !ms.readyForSheet) return null;
  if (!v && ms.readyForSheet) {
    return h("div.jv",
      h("div.jv-head", h("strong", `Validation du jalon ${ms.id}`), h("span.spacer")),
      h("div.jv-state.ok", icon("check", 13), h("span", h("b", "Tickets terminés"), " : prêt pour générer la fiche de test finale et pré-vérifier le jalon.")),
      h("div.cc-actions", generateSheetButton(ms, { label: "Générer la fiche de test" })));
  }
  return h("div.jv",
    h("div.jv-head", h("strong", `Validation du jalon ${ms.id}`), h("span.spacer"),
      showTicket ? h("a.tid", { href: `#/ticket/${v.ticketId}`, title: "Ticket de test du jalon (fiche à remplir)" }, v.ticketId) : null),
    sheetState(v),
    v.folded?.length ? h("div.jv-folded.small", "Validés avec le jalon : ",
      v.folded.map((id, i) => [i ? ", " : "", h("a.tid", { href: `#/ticket/${id}` }, id)])) : null,
    h("div.cc-actions",
      showTicket && v.ticketId ? h("a.btn.small", { href: `#/ticket/${v.ticketId}` }, "Ouvrir la fiche") : null,
      generateSheetButton(ms, { small: true, className: "ghost", label: v.sheet ? "Régénérer / auto-vérifier" : "Relancer pré-checks" }),
      validateButton(ms)),
    !v.canValidate && v.blocker ? h("div.jv-blocker.small", icon("lock", 12), " ", v.blocker) : null);
}

/** Bouton « Valider le jalon Mx » : désactivé avec la raison en infobulle tant que la factory le refuse. */
export function validateButton(ms, { small = false, label = null, onDone = null, note = null } = {}) {
  const v = ms.validation;
  if (!v) return null;
  return h("button.btn.primary" + (small ? ".small" : ""), {
    type: "button", disabled: !v.canValidate, title: v.canValidate ? `Valider le jalon ${ms.id}${v.folded?.length ? ` et ${v.folded.join(", ")}` : ""}` : v.blocker || "",
    onclick: (e) => { e.stopPropagation(); openValidate(ms, { onDone, note }); },
  }, icon("check", small ? 13 : 14), label || `Valider le jalon ${ms.id}`);
}

/** Confirmation (note facultative) puis POST /api/milestones/:id/valider. `note` : note imposée (feuille de test). */
export function openValidate(ms, { onDone = null, note = null } = {}) {
  const v = ms.validation;
  const ta = h("textarea", { rows: "3", placeholder: "Note pour le journal (facultative)" });
  if (note) ta.value = note;
  let busy = false;
  modal({
    title: `Valider le jalon ${ms.id}`,
    body: h("div.ticket-form",
      h("p", h("strong", ms.title)),
      h("p.muted.small", `Le ticket de test ${v.ticketId} passe à « terminé »`,
        v.folded?.length ? `, ainsi que les validations humaines englobées (${v.folded.join(", ")})` : "",
        ". Le pilote planifie ensuite le jalon suivant."),
      h("label.field", h("span.field-label", "Note"), ta)),
    actions: [
      { label: "Annuler", onClick: (c) => c() },
      { label: `Valider ${ms.id}`, kind: "primary", onClick: async (c) => {
        if (busy) return;
        busy = true;
        try {
          await api.validerJalon(ms.id, ta.value.trim());
          c();
          toast(`Jalon ${ms.id} validé`, "ok");
          onDone?.();
        } catch (e) {
          toast(isMissingRoute(e) ? `La validation de jalon sera ${RESTART_HINT}.` : e.message, "error");
        } finally { busy = false; }
      } },
    ],
  });
}
