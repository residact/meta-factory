// « Continuer le projet » : en production, ouvre un nouveau cycle de conception (POST /api/conception/continue),
// et historique des cycles (intention, dates).
import { api, store, isMissingRoute, RESTART_HINT } from "./api.js";
import { h, toast, modal, fmtDateTime } from "./ui.js";
import { icon } from "./icons.js";
import { setSelectedCycle } from "./cycles.js";

/** Numéro du cycle en cours (1 si le serveur ne le donne pas encore). */
export const cycleOf = (c) => (c && Number.isFinite(c.cycle) ? c.cycle : 1);

/** Envoie l'intention puis bascule sur la vue Conception. Renvoie true si c'est parti. */
async function launch(intent, btn) {
  const text = intent.trim();
  if (!text) { toast("Dis ce que tu veux pour la suite du projet.", "error"); return false; }
  if (btn) btn.disabled = true;
  try {
    const view = await api.continueConception(text);
    store.putConception(view);
    setSelectedCycle("auto"); // le nouveau cycle devient le cycle affiché partout
    toast(`Cycle ${cycleOf(view)} lancé : le concepteur prend la suite`, "ok");
    location.hash = "#/conception";
    return true;
  } catch (e) {
    toast(isMissingRoute(e) ? `« Continuer le projet » sera ${RESTART_HINT}.` : e.message, "error");
    if (btn) btn.disabled = false;
    return false;
  }
}

/** Carte « Continuer le projet » (zone de texte + bouton). */
export function continueCard({ compact = false } = {}) {
  const c = store.state?.conception;
  const next = cycleOf(c) + 1;
  const ta = h("textarea", {
    rows: compact ? "3" : "4",
    placeholder: "Que veux-tu pour la suite ? Nouvelles mécaniques, nouveau contenu, changements de cap… Le concepteur t'interrogera, puis proposera les nouveaux jalons.",
  });
  const btn = h("button.btn.primary", { type: "button", onclick: () => launch(ta.value, btn) }, icon("sparkles", 14), `Lancer le cycle ${next}`);
  ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) launch(ta.value, btn); });
  return h("section.continue-card",
    h("div.continue-head", icon("sparkles", 18), h("h3", "Continuer le projet"), h("span.spacer"), h("span.badge.accent", `cycle ${next}`)),
    h("p", compact
      ? "Une nouvelle phase de conception, sans arrêter la production."
      : "Ouvre une nouvelle phase de conception. La production continue pendant ce temps : les jalons commencés ou validés sont figés, le concepteur ajoute la suite."),
    h("label.field", h("span.field-label", "Que veux-tu pour la suite ?"), ta),
    h("div.cc-actions", h("span.muted.small", "Ctrl+Entrée pour lancer"), h("span.spacer"), btn));
}

/** Même formulaire, dans une modale (depuis le tableau de bord ou l'arbre). */
export function openContinueModal() {
  const c = store.state?.conception;
  const next = cycleOf(c) + 1;
  const ta = h("textarea", { rows: "5", placeholder: "Que veux-tu pour la suite ? Nouvelles mécaniques, nouveau contenu, changements de cap…" });
  modal({
    title: `Continuer le projet · cycle ${next}`,
    body: h("div.ticket-form",
      h("p.muted", "Ouvre une nouvelle phase de conception. La production continue ; les jalons commencés ou validés sont figés."),
      h("label.field", h("span.field-label", "Que veux-tu pour la suite ?"), ta),
      c?.cycles?.length ? cyclesList(c) : null),
    actions: [
      { label: "Annuler", onClick: (close) => close() },
      { label: `Lancer le cycle ${next}`, kind: "primary", onClick: async (close) => { if (await launch(ta.value)) close(); } },
    ],
  });
}

/** Historique des cycles : numéro, intention, dates. */
export function cyclesList(c) {
  const cycles = c?.cycles || [];
  if (!cycles.length) return null;
  const cur = cycleOf(c);
  return h("ol.cycles", [...cycles].sort((a, b) => a.n - b.n).map((cy) => h("li.cycle" + (cy.n === cur && !cy.approvedAt ? ".current" : ""),
    h("span.cycle-num", String(cy.n)),
    h("div.cycle-body",
      h("div.cycle-title", cy.n === 1 ? "Création du projet" : `Cycle ${cy.n}`,
        cy.approvedAt ? h("span.badge.run-ok", "approuvé") : cy.n === cur ? h("span.badge.accent", "en cours") : null),
      cy.intent ? h("div.cycle-intent.small", cy.intent) : null,
      h("div.muted.small", `commencé le ${fmtDateTime(cy.startedAt)}`, cy.approvedAt ? ` · approuvé le ${fmtDateTime(cy.approvedAt)}` : "")))));
}
