import { extensions } from "./plugins.js";
// Projets (hub) : sélecteur dans la barre du haut, formulaire « Nouveau projet », écran d'accueil sans projet ouvert.
import { api, store } from "./api.js";
import { h, fill, modal, toast, splitLines, projectPhaseBadge, fmtDateTime } from "./ui.js";

/** Appelé après l'ouverture ou la création d'un projet (recharge config + état, puis va à `hash`). */
let reload = async () => {};
export function onProjectSwitch(fn) { reload = fn; }

export const slugify = (s) =>
  String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "projet";

/** Hash de la page d'arrivée selon la phase : la conception tant qu'elle n'est pas approuvée. */
export function landingHash(phase) {
  return phase === "conception" || phase === "validation_conception" ? "#/conception" : "#/tickets";
}

let switching = false;
export async function openProject(p) {
  if (switching || p.actif) return;
  switching = true;
  try {
    await api.openProject(p.slug);
    toast(`Projet ouvert : ${p.name}`, "ok");
    await reload(landingHash(p.phase));
  } catch (e) {
    toast(e.message, "error");
  } finally {
    switching = false;
  }
}

/* ---------- Sélecteur de la barre du haut ---------- */

export function mountProjectSwitch(host) {
  let open = false, sig = "";
  const button = h("button.pswitch-btn", { type: "button", onclick: (e) => { e.stopPropagation(); toggle(); } });
  const menu = h("div.pswitch-menu", { hidden: true, onclick: (e) => e.stopPropagation() });
  fill(host, button, menu);
  document.addEventListener("click", () => { if (open) toggle(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && open) toggle(false); });

  function toggle(v = !open) {
    open = v;
    menu.hidden = !open;
    button.classList.toggle("open", open);
    if (open) renderMenu();
  }

  function renderMenu() {
    const list = store.state?.projects?.list || [];
    fill(menu,
      h("div.pswitch-title", "Jeux de la factory"),
      list.length ? h("div.pswitch-list", list.map((p) => {
        const disabled = !p.present;
        return h("button.pswitch-item" + (p.actif ? ".active" : "") + (disabled ? ".absent" : ""), {
          type: "button", disabled: disabled || p.actif,
          title: disabled ? `Dossier introuvable : ${p.dir}` : p.dir,
          onclick: () => { toggle(false); openProject(p); },
        },
          h("div.pswitch-row", h("strong", p.name), projectPhaseBadge(p.phase), h("span.spacer"),
            p.actif ? h("span.muted.small", "ouvert") : disabled ? h("span.small.err-text", "introuvable") : null),
          p.description ? h("div.muted.small", p.description) : null,
          h("div.mono.muted.pswitch-dir", p.dir));
      })) : h("div.muted.small.pswitch-empty", "Aucun projet pour l'instant."),
      h("div.pswitch-foot", h("button.btn.primary.small", { type: "button", onclick: () => { toggle(false); openNewGame(); } }, "Nouveau projet…")));
  }

  function render() {
    const p = store.state?.project;
    const s = JSON.stringify([p?.slug, p?.name, p?.phase, store.state?.projects]);
    if (s === sig) return;
    sig = s;
    fill(button,
      h("span.pswitch-name", p ? p.name : "Aucun projet ouvert"),
      p ? projectPhaseBadge(p.phase) : null,
      h("span.pswitch-caret", "▾"));
    button.title = p ? `${p.name} — ${p.dir || ""}` : "Choisir ou créer un projet";
    if (open) renderMenu();
  }
  render();
  return { render };
}

/* ---------- Formulaire « Nouveau projet » ---------- */

function newGameForm({ onCancel } = {}) {
  const err = h("div.form-error", { hidden: true });
  const name = h("input", { type: "text", placeholder: "ex. Le Jardin des brumes", autocomplete: "off" });
  const description = h("textarea", { rows: "2", placeholder: "Une ou deux phrases : le genre, ce que fait le joueur, l'ambiance." });
  const projectDir = extensions.settings.projectDir ?? "~/DEV/projects";
  const dir = h("input.mono", { type: "text", placeholder: projectDir + "/<slug>", autocomplete: "off" });
  const refs = h("textarea.mono", { rows: "4", placeholder: "~/Documents/mon-projet/notes.md\n~/Documents/mon-projet/references/" });
  const submitBtn = h("button.btn.primary", { type: "submit" }, "Créer le projet");
  name.addEventListener("input", () => { dir.placeholder = `${projectDir}/${slugify(name.value) || "<slug>"}`; });

  const field = (label, input, hint) => h("label.field", h("span.field-label", label), input, hint ? h("span.hint", hint) : null);
  const form = h("form.ticket-form.newgame-form", { onsubmit: (e) => { e.preventDefault(); submit(); } },
    field("Nom du projet *", name),
    field("Description courte", description),
    field("Dossier du dépôt (facultatif)", dir, "Un dépôt git est créé à partir du modèle de la factory. Laisse vide pour le dossier par défaut."),
    field("Documents de référence (facultatif)", refs,
      "Un chemin par ligne, fichiers ou dossiers de cette machine (notes, document de conception, images, captures…). " +
      "Ils sont copiés dans docs/reference/ et le concepteur les lit en premier : il pré-remplit la conception avec et ne te pose des questions que sur ce qui manque."),
    err,
    h("div.form-actions", onCancel ? h("button.btn", { type: "button", onclick: onCancel }, "Annuler") : null, submitBtn));

  let busy = false;
  async function submit() {
    if (busy) return;
    err.hidden = true;
    if (!name.value.trim()) { err.textContent = "Le nom du projet est obligatoire."; err.hidden = false; name.focus(); return; }
    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "Création du dépôt…";
    try {
      const out = await api.createProject({
        name: name.value.trim(),
        description: description.value.trim(),
        dir: dir.value.trim() || undefined,
        references: splitLines(refs.value),
      });
      toast(`Projet créé : ${out.project?.name || name.value.trim()}`, "ok");
      form.dispatchEvent(new CustomEvent("created"));
      await reload("#/conception");
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    } finally {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = "Créer le projet";
    }
  }
  return form;
}

export function openNewGame() {
  let close = () => {};
  const form = newGameForm({ onCancel: () => close() });
  form.addEventListener("created", () => close());
  close = modal({ title: "Nouveau projet", body: form, actions: [] });
}

/* ---------- Accueil (aucun projet ouvert) ---------- */

export function mountWelcome(root) {
  const list = h("div.welcome-list");
  let sig = "";
  root.append(h("div.welcome",
    h("div.welcome-head",
      h("div.eyebrow", "Factory"),
      h("h2", "Aucun projet ouvert"),
      h("p.muted", "La factory travaille sur un projet à la fois. Ouvre un projet existant ou crée-en un : la conception commence par un entretien avec le concepteur.")),
    h("div.welcome-grid",
      h("section.panel", h("h3", "Jeux existants"), list),
      h("section.panel", h("h3", "Nouveau projet"), newGameForm()))));

  function render() {
    const projects = store.state?.projects?.list || [];
    const s = JSON.stringify(projects);
    if (s === sig) return;
    sig = s;
    fill(list, projects.length ? projects.map((p) => h("article.welcome-card" + (p.present ? "" : ".absent"),
      h("div.pswitch-row", h("strong", p.name), projectPhaseBadge(p.phase), h("span.spacer"),
        p.present
          ? h("button.btn.small.primary", { type: "button", onclick: () => openProject(p) }, "Ouvrir")
          : h("span.small.err-text", "dossier introuvable")),
      p.description ? h("div.muted", p.description) : null,
      h("div.mono.muted.small", p.dir),
      p.createdAt ? h("div.muted.small", `créé le ${fmtDateTime(p.createdAt)}`) : null))
      : h("div.empty", "Aucun projet pour l'instant : crée le premier à droite."));
  }
  render();
  return { update(kind) { if (kind === "state") render(); } };
}
