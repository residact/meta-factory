import { extensions } from "./plugins.js";
// Formulaire « Nouveau ticket ».
import { api, store } from "./api.js";
import { h, modal, toast, splitList, splitLines, splitComma } from "./ui.js";

export const BODY_TEMPLATE = `## Contexte

Pourquoi ce ticket existe, ce qui existe déjà, liens vers les tickets voisins.

## Contrats

Interfaces, signaux, classes ou formats que ce ticket doit respecter ou fournir.

## Comportement attendu

Ce que la personne (ou le code appelant) doit observer une fois le ticket terminé.

## Contraintes

- Rester dans les fichiers autorisés.


## Critères d'acceptation

- [ ]
- [ ]

## Tests attendus

-

## Pièces jointes

`;

export function openNewTicket(defaults = {}) {
  const cfg = store.config;
  const ids = store.state.tickets.map((t) => t.id);
  const err = h("div.form-error", { hidden: true });

  const title = h("input", { type: "text", placeholder: "Verbe à l'infinitif + objet, ex. « Ajouter la poussée latérale »", value: defaults.title || "" });
  const type = h("select", { value: defaults.type || "code" }, cfg.types.map((t) => h("option", { value: t.id }, t.label)));
  const priority = h("select", { value: "2" },
    h("option", { value: "1" }, "1 · haute"), h("option", { value: "2" }, "2 · normale"), h("option", { value: "3" }, "3 · basse"));
  const milestone = h("select", { value: defaults.milestone || "" },
    h("option", { value: "" }, "Aucun"), cfg.milestones.map((m) => h("option", { value: m.id }, `${m.id} · ${m.title}`)));
  const labels = h("input", { type: "text", placeholder: "physique, vol (séparés par des virgules)" });
  const depends = h("input", { type: "text", placeholder: "T-0003, T-0007", list: "dl-ticket-ids" });
  const dl = h("datalist", { id: "dl-ticket-ids" }, ids.map((id) => h("option", { value: id })));
  const files = h("textarea.mono", { rows: "4", placeholder: "game/src/flight/ship_controller.js\ngame/tests/unit/" });
  const body = h("textarea.mono.body-edit", { rows: "18", value: BODY_TEMPLATE.replace("## Critères", () => (extensions.settings.ticketConstraint ? extensions.settings.ticketConstraint + "\n\n" : "") + "## Critères") });
  const stDraft = h("input", { type: "radio", name: "nt-status", value: "brouillon", checked: true });
  const stReady = h("input", { type: "radio", name: "nt-status", value: "pret" });

  const field = (label, input, hint) => h("label.field", h("span.field-label", label), input, hint ? h("span.hint", hint) : null);

  const form = h("form.ticket-form", { onsubmit: (e) => { e.preventDefault(); submit(); } },
    field("Titre", title),
    h("div.grid4", field("Type", type), field("Priorité", priority), field("Jalon", milestone),
      h("div.field", h("span.field-label", "Statut"),
        h("div.radios",
          h("label", stDraft, " Brouillon"),
          h("label", stReady, " Prêt")))),
    h("div.grid2", field("Labels", labels), field("Dépendances", depends, "Identifiants de tickets")),
    field("Fichiers autorisés", files, "Un chemin par ligne, relatif au dépôt. Terminer par « / » pour un dossier."),
    field("Corps (Markdown)", body),
    dl, err);

  let busy = false;
  async function submit(close) {
    if (busy) return;
    err.hidden = true;
    if (!title.value.trim()) { err.textContent = "Le titre est obligatoire."; err.hidden = false; title.focus(); return; }
    const unknown = splitList(depends.value).filter((d) => !ids.includes(d));
    if (unknown.length) { err.textContent = `Dépendances inconnues : ${unknown.join(", ")}`; err.hidden = false; return; }
    busy = true;
    try {
      const t = await api.createTicket({
        title: title.value.trim(),
        type: type.value,
        priority: Number(priority.value),
        milestone: milestone.value || null,
        labels: splitComma(labels.value),
        depends: splitList(depends.value),
        files: splitLines(files.value),
        body: body.value,
        status: stReady.checked ? "pret" : "brouillon",
      });
      store.putTicket(t);
      toast(`${t.id} créé`, "ok");
      (close || closeFn)();
      location.hash = "#/ticket/" + t.id;
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    } finally {
      busy = false;
    }
  }

  const closeFn = modal({
    title: "Nouveau ticket",
    wide: true,
    body: form,
    actions: [
      { label: "Annuler", onClick: (c) => c() },
      { label: "Créer le ticket", kind: "primary", onClick: (c) => submit(c) },
    ],
  });
}
