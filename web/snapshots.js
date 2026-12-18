// Vue Snapshots : points de sauvegarde git (tags snap/*) du projet et des tickets, création et rollback.
import { api, store, isMissingRoute, RESTART_HINT } from "./api.js";
import { h, fill, toast, confirmBox, fmtDateTime, fmtAgo } from "./ui.js";
import { icon } from "./icons.js";

function distanceLabel(s) {
  if (s.isCurrent) return "État courant";
  if (s.commitsAhead > 0 && s.commitsBehind === 0) return `${s.commitsAhead} commit${s.commitsAhead > 1 ? "s" : ""} plus ancien`;
  if (s.commitsBehind > 0 && s.commitsAhead === 0) return `${s.commitsBehind} commit${s.commitsBehind > 1 ? "s" : ""} en avant`;
  if (s.commitsAhead === 0 && s.commitsBehind === 0) return "Même historique";
  return `+${s.commitsBehind} / −${s.commitsAhead} commits`;
}

export function mountSnapshots(root) {
  let alive = true;
  let data = null;
  let busy = false;
  let loadError = null;

  const metaBox = h("div.snap-meta");
  const dirtyBox = h("div.error-box.small", { hidden: true });
  const listBox = h("div.snap-list");

  const nameInput = h("input", { type: "text", placeholder: "Nom du snapshot (ex. Fin M2 stable, avant refonte physique…)", maxlength: "80" });
  const noteInput = h("input", { type: "text", placeholder: "Note optionnelle (contexte, ce qui fonctionne…)", maxlength: "240" });
  const createBtn = h("button.btn.primary", { type: "submit" }, icon("save", 14), "Créer un snapshot");
  const refreshBtn = h("button.btn.ghost", { type: "button", title: "Actualiser", onclick: () => load() }, icon("refresh", 14), "Actualiser");

  const form = h("form.snap-form", {
    onsubmit: async (e) => {
      e.preventDefault();
      const name = nameInput.value.trim();
      if (!name) { nameInput.focus(); return; }
      setBusy(true);
      try {
        const snap = await api.createSnapshot(name, noteInput.value.trim());
        nameInput.value = "";
        noteInput.value = "";
        toast(`Snapshot créé : ${snap.name}`, "ok");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        setBusy(false);
      }
    },
  },
    h("div.snap-form-fields", nameInput, noteInput),
    createBtn,
  );

  root.append(h("div.snapshots-view",
    h("div.view-head", { style: { padding: "0 0 2px" } },
      h("h2", "Snapshots"),
      h("span.sub", "Points de sauvegarde git (code du projet + tickets) pour revenir en arrière en cas de régression."),
      h("span.spacer"),
      refreshBtn,
    ),
    h("section.panel.snap-create",
      h("div.snap-create-head", h("h3", "Nouveau snapshot"), metaBox),
      dirtyBox,
      form,
    ),
    h("section.panel",
      h("h3", "Points de sauvegarde"),
      listBox,
    ),
  ));

  function setBusy(v) {
    busy = v;
    createBtn.disabled = v || (data?.dirty?.length > 0);
    refreshBtn.disabled = v;
    nameInput.disabled = v;
    noteInput.disabled = v;
    renderList();
  }

  function render() {
    if (!alive) return;
    if (loadError) {
      fill(metaBox);
      dirtyBox.hidden = true;
      fill(listBox, h("div.empty", loadError));
      return;
    }
    if (!data) {
      fill(listBox, h("div.muted", "Chargement des snapshots…"));
      return;
    }
    const ticketCount = store.state?.tickets?.length;
    fill(metaBox,
      h("span.pill", icon("code", 12), " ", data.branch || "main"),
      h("span.mono.muted.small", data.head ? data.head.slice(0, 7) : ""),
      ticketCount != null ? h("span.muted.small", `${ticketCount} ticket${ticketCount > 1 ? "s" : ""}`) : null,
    );
    if (data.dirty?.length) {
      dirtyBox.hidden = false;
      dirtyBox.textContent = `Changements non commités sur la branche principale (${data.dirty.slice(0, 5).join(", ")}${data.dirty.length > 5 ? "…" : ""}) : commite-les ou annule-les avant de créer un snapshot ou faire un rollback.`;
    } else {
      dirtyBox.hidden = true;
    }
    createBtn.disabled = busy || (data.dirty?.length > 0);
    renderList();
  }

  function renderList() {
    if (!data) return;
    const items = data.snapshots || [];
    if (!items.length) {
      fill(listBox, h("div.empty", "Aucun snapshot pour l'instant. Crée un point de sauvegarde avant une grosse série de tickets pour pouvoir revenir en arrière."));
      return;
    }
    const hasDirty = data.dirty?.length > 0;
    fill(listBox, items.map((s) => {
      const rbBtn = h("button.btn.small" + (s.isCurrent ? ".ghost" : ".warn"), {
        type: "button",
        disabled: busy || s.isCurrent || hasDirty,
        title: s.isCurrent ? "Déjà sur ce snapshot" : hasDirty ? "Branche principale sale" : `Revenir à ${s.tag}`,
        onclick: () => doRollback(s),
      }, icon("history", 13), s.isCurrent ? "Actuel" : "Rollback");

      const delBtn = h("button.btn.small.ghost", {
        type: "button",
        disabled: busy,
        title: `Supprimer le tag ${s.tag}`,
        onclick: () => doDelete(s),
      }, icon("trash", 13));

      return h("div.snap-row" + (s.isCurrent ? ".current" : "") + (s.auto ? ".auto" : ""),
        h("div.snap-main",
          h("div.snap-title-line",
            h("strong.snap-name", s.name),
            s.isCurrent ? h("span.snap-badge.ok", "Actuel") : null,
            s.auto ? h("span.snap-badge.muted", "Auto") : null,
            h("span.snap-dist.muted.small", distanceLabel(s)),
          ),
          s.note ? h("div.snap-note", s.note) : null,
          h("div.snap-sub.small.muted",
            h("code.mono", s.tag),
            " · ",
            h("code.mono", s.shortCommit),
            s.commitSubject ? ` — ${s.commitSubject}` : "",
            " · ",
            h("span", { title: fmtDateTime(s.createdAt) }, fmtAgo(s.createdAt)),
          ),
        ),
        h("div.snap-actions", rbBtn, delBtn),
      );
    }));
  }

  async function doRollback(s) {
    const ok = await confirmBox(
      `Revenir au snapshot « ${s.name} » ?`,
      `Le code du projet, les docs et les tickets reviendront à l'état du tag ${s.tag} (${s.shortCommit}). ` +
        `La factory sera mise en pause, les runs en cours seront arrêtés et une sauvegarde automatique de l'état actuel sera créée avant de reculer.`,
      "Confirmer le rollback",
    );
    if (!ok) return;
    setBusy(true);
    try {
      const res = await api.rollbackSnapshot(s.tag);
      const extra = res.backup ? ` (sauvegarde : ${res.backup.tag})` : "";
      toast(`Rollback vers « ${s.name} » effectué — factory en pause${extra}`, "ok");
      // Recharge immédiatement l'état global (tickets, jalons, pause).
      store.state = await api.state();
      store.emit("state");
      await load();
    } catch (err) {
      toast(err.message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function doDelete(s) {
    const ok = await confirmBox(
      `Supprimer le snapshot « ${s.name} » ?`,
      `Seul le tag git ${s.tag} sera supprimé ; aucun commit n'est effacé.`,
      "Supprimer le tag",
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.deleteSnapshot(s.tag);
      toast(`Snapshot supprimé : ${s.name}`, "ok");
      await load();
    } catch (err) {
      toast(err.message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function load() {
    loadError = null;
    try {
      data = await api.snapshots();
    } catch (err) {
      loadError = isMissingRoute(err) ? `Snapshots : ${RESTART_HINT}.` : err.message;
    }
    render();
  }

  void load();
  return { unmount() { alive = false; } };
}
