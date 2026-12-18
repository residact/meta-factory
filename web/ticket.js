// Panneau de détail d'un ticket : en-tête éditable, corps Markdown, actions, commentaire, onglets.
import { api, store } from "./api.js";
import { h, clear, fill, md, toast, modal, confirmBox, statusPill, fmtAgo, fmtDateTime, splitList, splitLines, splitComma, IN_FACTORY, PHASE_LABELS } from "./ui.js";
import { renderRuns, renderDiff, renderAgents, renderHistory } from "./runs.js";
import { mountTestSheet } from "./testsheet.js";
import { imageAttacher } from "./images.js";
import { icon } from "./icons.js";

const TABS = [["runs", "Runs"], ["diff", "Diff"], ["agents", "Agents"], ["history", "Historique"]];

export function mountTicket(root, id, onClose) {
  const cfg = store.config;
  let data = null, alive = true, tab = "runs", editing = false, lastSig = "", loading = false, again = false;
  const openKeys = new Set();
  const diffState = { runId: null, cache: new Map() };

  const head = h("div.tp-head");
  const fields = h("div.tp-fields");
  const actions = h("div.tp-actions");
  const bodyBox = h("div.tp-body");
  const sheetBox = h("section.tp-section.test-sheet", { hidden: true });
  let sheet = null;
  const tabBar = h("nav.subtabs");
  const tabBody = h("div.tp-tabbody");
  const ticketAtt = imageAttacher("ticket", { recordLabel: "" });
  const commentBox = commentForm(ticketAtt);
  const scroller = h("div.tp-scroll",
    fields, actions,
    sheetBox,
    h("section.tp-section", bodyBox),
    h("section.tp-section", commentBox),
    h("section.tp-section", tabBar, tabBody));
  root.append(h("div.ticket-panel", head, scroller));
  fill(head, h("div.tp-title-row", h("span.tid.big", id), h("span.spacer"), closeBtn()));
  load();

  function closeBtn() {
    return h("button.icon-btn", { type: "button", onclick: onClose, title: "Fermer (Échap)" }, icon("x", 18));
  }

  async function load() {
    if (loading) { again = true; return; }
    loading = true;
    try {
      const d = await api.ticket(id);
      if (!alive) return;
      data = d;
      render();
    } catch (e) {
      if (!data) fill(fields, h("div.error-box", `Ticket ${id} : ${e.message}`));
      else toast(e.message, "error");
    } finally {
      loading = false;
      if (again) { again = false; load(); }
    }
  }

  const busyIn = (el) => el.contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);

  function render() {
    if (!busyIn(head)) renderHead();
    if (!busyIn(fields)) renderFields();
    renderActions();
    renderSheet();
    if (!editing) renderBody();
    renderTabs();
  }

  /** Ticket en test humain : feuille de test point par point (verdicts, ajouts, valider / refuser). */
  function renderSheet() {
    const on = data.ticket.status === "test_humain";
    sheetBox.hidden = !on;
    if (!on) { sheet = null; sheetBox.replaceChildren(); return; }
    if (sheet) sheet.update();
    else sheet = mountTestSheet(sheetBox, () => data.ticket, () => load());
  }

  /* ---------- En-tête et champs ---------- */

  function renderHead() {
    const t = data.ticket;
    fill(head,
      h("div.tp-title-row",
        h("span.tid.big", t.id), statusPill(cfg, t.status),
        t.run?.status === "running" ? (t.run.paused
          ? h("span.badge.paused", { title: "Suspendu par la pause de la factory : reprendra là où il en est" }, `en pause · essai ${t.run.attempt}`)
          : h("span.badge.running", `dans la factory · essai ${t.run.attempt}`)) : null,
        h("span.spacer"),
        h("span.muted.small", `${t.path} · modifié ${fmtAgo(t.updated)}`),
        closeBtn()),
      h("textarea.title-input", { rows: 1,
        value: t.title, disabled: locked(t), title: "Titre",
        onchange: (e) => patch({ title: e.target.value.replace(/[\r\n]+/g, " ").trim() }),
        onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } },
      }));
  }

  const locked = (t) => IN_FACTORY.includes(t.status);

  function renderFields() {
    const t = data.ticket;
    const lk = locked(t);
    const sel = (key, value, options, conv = (v) => v) => h("select", {
      value: value ?? "", disabled: lk && key !== "priority",
      onchange: (e) => patch({ [key]: conv(e.target.value) }),
    }, options.map(([v, l]) => h("option", { value: v }, l)));
    const inp = (key, value, conv, ph) => h("input", {
      type: "text", value, disabled: lk, placeholder: ph,
      onchange: (e) => patch({ [key]: conv(e.target.value) }),
    });
    const f = (label, el) => h("label.field", h("span.field-label", label), el);

    fill(fields,
      lk ? h("div.note", "Ce ticket est en cours dans la factory : seule la priorité est modifiable. Utilisez « Arrêter » pour reprendre la main.") : null,
      h("div.grid4",
        f("Statut", sel("status", t.status, cfg.statuses.map((s) => [s.id, s.label]))),
        f("Type", sel("type", t.type, cfg.types.map((x) => [x.id, x.label]))),
        f("Priorité", sel("priority", String(t.priority), [["1", "1 · haute"], ["2", "2 · normale"], ["3", "3 · basse"]], Number)),
        f("Jalon", sel("milestone", t.milestone, [["", "Aucun"], ...cfg.milestones.map((m) => [m.id, `${m.id} · ${m.title}`])], (v) => v || null))),
      h("div.grid4",
        f("Labels", inp("labels", t.labels.join(", "), splitComma, "séparés par des virgules")),
        f("Dépendances", inp("depends", t.depends.join(", "), splitList, "T-0003, T-0004")),
        f("Réflexion", sel("thinking", t.thinking, [["", "Par défaut"], ["low", "Faible"], ["medium", "Moyenne"], ["high", "Élevée"]], (v) => v || null)),
        h("div.field", h("span.field-label", "Suivi"),
          h("div.static", `${t.attempts} tentative${t.attempts > 1 ? "s" : ""}`, t.assignee ? ` · ${t.assignee}` : "",
            t.parent ? [" · epic ", h("a.link", { href: `#/ticket/${t.parent}` }, t.parent)] : null))),
      t.blockedBy.length ? h("div.card-blocked", "Bloqué par ", t.blockedBy.map((d, i) => [i ? ", " : "", h("a.link", { href: `#/ticket/${d}` }, d)])) : null,
      f("Fichiers autorisés (un par ligne)", h("textarea.mono", {
        rows: String(Math.min(8, Math.max(2, t.files.length + 1))), disabled: lk, value: t.files.join("\n"),
        onchange: (e) => patch({ files: splitLines(e.target.value) }),
      })),
      t.captures.length ? h("div.field", h("span.field-label", "Scénarios de capture"), h("div.static.mono", t.captures.join(", "))) : null,
      h("div.muted.small", `Créé le ${fmtDateTime(t.created)} · mis à jour le ${fmtDateTime(t.updated)}`),
    );
  }

  async function patch(body) {
    try {
      const t = await api.patchTicket(id, body);
      data.ticket = t;
      store.putTicket(t);
      toast("Enregistré", "ok");
    } catch (e) {
      toast(e.message, "error");
    }
    if (!alive) return;
    renderHead();
    renderFields();
    renderActions();
  }

  /* ---------- Actions ---------- */

  function renderActions() {
    const t = data.ticket;
    const btns = [];
    const act = (label, action, kind = "", needNote = false) => h("button.btn" + (kind ? "." + kind : ""), {
      onclick: () => doAction(label, action, needNote),
    }, label);
    if (IN_FACTORY.includes(t.status)) btns.push(act("Arrêter", "arreter", "warn"));
    if (t.status === "test_humain") btns.push(h("button.btn.primary", {
      onclick: () => sheetBox.scrollIntoView({ behavior: "smooth", block: "start" }),
    }, "Feuille de test ↓"));
    if (["bloque", "abandonne", "termine", "test_humain"].includes(t.status) || (t.run && t.run.status !== "running" && t.status === "pret")) {
      const rp = t.status === "bloque" && t.run?.resumePhase && t.run.resumePhase !== "preparation" ? t.run.resumePhase : null;
      btns.push(act(rp ? `Reprendre (${PHASE_LABELS[rp] || rp})` : "Relancer", "relancer", rp ? "primary" : ""));
    }
    if (t.status === "bloque") {
      const inProd = store.state?.project?.phase === "production";
      btns.push(h("button.btn", {
        type: "button",
        disabled: !inProd,
        title: inProd ? "Demander au pilote de diagnostiquer, corriger le périmètre ou découper ce ticket bloqué" : "Disponible uniquement en phase de production",
        onclick: () => escalateToPilot(t),
      }, icon("chat", 14), "Remonter au pilote"));
      btns.push(h("button.btn", {
        type: "button",
        title: "Copier le prompt prêt pour le skill usine-debloquer et confier le ticket à une IA externe",
        onclick: () => openExternalAgentModal(t, data.runs || []),
      }, icon("sparkles", 14), "Agent externe"));
    }
    if (!["termine", "abandonne"].includes(t.status)) btns.push(act("Abandonner", "abandonner", "ghost"));
    fill(actions, ...btns);
  }

  async function escalateToPilot(t) {
    const note = await new Promise((resolve) => {
      const ta = h("textarea", {
        rows: "4",
        placeholder: "Consigne facultative pour le pilote (ex. élargir les fichiers autorisés, découper le ticket, corriger un contrat…)",
      });
      modal({
        title: `Remonter ${t.id} au pilote`,
        body: h("div",
          h("p.muted", "Le pilote reçoit le contexte complet du blocage et le dernier échec pour arbitrer, élargir le périmètre ou découper le ticket."),
          ta),
        actions: [
          { label: "Annuler", onClick: (c) => { c(); resolve(null); } },
          { label: "Remonter au pilote", kind: "primary", onClick: (c) => { c(); resolve(ta.value.trim()); } },
        ],
      });
      setTimeout(() => ta.focus(), 30);
    });
    if (note === null) return;
    try {
      await api.action(t.id, "pilote", note || undefined);
      toast(`${t.id} remonté au pilote`, "ok");
      load();
    } catch (e) {
      toast(e.message, "error");
    }
  }

  function copyText(text, taEl, okMsg) {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => toast(okMsg, "ok")).catch(() => fallbackCopy(taEl, okMsg));
    } else fallbackCopy(taEl, okMsg);
  }

  function fallbackCopy(el, okMsg) {
    if (!el) return;
    el.focus();
    el.select();
    try { document.execCommand("copy"); toast(okMsg, "ok"); }
    catch { toast("Sélectionne et copie manuellement (Ctrl+C).", "warn"); }
  }

  function openExternalAgentModal(t, runs) {
    const proj = store.state?.project;
    const dir = proj?.dir || "<dossier-du-projet>";
    const last = runs[0];
    const errLine = last?.error ? `\nDernier échec (${last.id} · ${last.phase}) : ${last.error}` : "";
    const promptText = [
      `Utilise le skill \`usine-debloquer\` pour analyser et débloquer le ticket ${t.id} « ${t.title} » du projet « ${proj?.name || "Projet"} ».`,
      ``,
      `Contexte :`,
      `- Dépôt du projet : ${dir}`,
      `- Avant toute commande : export USINE_URL=${location.origin}`,
      `- Ticket : ${t.id} (statut=${t.status}, type=${t.type}, tentatives=${t.attempts})`,
      `- Fichiers autorisés : ${t.files.length ? t.files.join(", ") : "(aucun)"}${errLine}`,
      ``,
      `Procédure :`,
      `1. Inspecte \`./tools/assist.sh ticket ${t.id}\` et \`./tools/assist.sh status\`.`,
      `2. Choisis selon la matrice du skill \`usine-debloquer\` :`,
      `   - Problème simple / localisé → délègue aux ouvriers (\`./tools/assist.sh create --assign worker ...\`) ou ajuste puis relance.`,
      `   - Problème complexe / transversal / contradiction → prends la main (\`./tools/assist.sh claim ${t.id} --agent <ton-ia>\`), corrige dans le worktree, vérifie \`./tools/check.sh\`, puis clôt avec \`./tools/assist.sh complete ${t.id} --agent <ton-ia>\`.`,
    ].join("\n");
    const cmdText = `export USINE_URL=${location.origin}\ncd ${JSON.stringify(dir)} && ./tools/assist.sh ticket ${t.id}\n./tools/assist.sh claim ${t.id} --agent mon-ia`;
    const promptTa = h("textarea.mono.ext-assist-prompt", { rows: "11", readOnly: true, value: promptText });
    const cmdTa = h("textarea.mono.ext-assist-cmd", { rows: "2", readOnly: true, value: cmdText });
    modal({
      title: `Confier ${t.id} à un agent externe`,
      wide: true,
      body: h("div.ext-assist-box",
        h("p.muted", "Copie ce prompt dans ton agent IA externe (Antigravity, Claude Code, Gemini CLI, pi.dev, Codex, Cursor…) : il charge automatiquement le skill ",
          h("span.mono", "usine-debloquer"), " et respecte les verrous de la factory."),
        h("div.field", h("span.field-label", "Prompt prêt à coller (skill usine-debloquer)"), promptTa),
        h("div.field",
          h("div.ext-cmd-head", h("span.field-label", "Ou en ligne de commande (CLI universelle)"),
            h("button.btn.small.ghost", { type: "button", onclick: () => copyText(cmdText, cmdTa, "Commande copiée") }, "Copier la commande")),
          cmdTa),
        h("div.muted.small", "Skills embarqués : ", h("span.mono", ".agents/skills/usine-debloquer/SKILL.md"), " · ", h("span.mono", ".claude/skills/usine-debloquer/SKILL.md"))),
      actions: [
        { label: "Fermer", onClick: (c) => c() },
        { label: "Copier le prompt", kind: "primary", onClick: (c) => { copyText(promptText, promptTa, "Prompt copié dans le presse-papiers"); c(); } },
      ],
    });
  }

  async function doAction(label, action, needNote) {
    let note;
    if (needNote) {
      note = await askNote();
      if (note == null) return;
    } else if (action === "abandonner" || action === "arreter") {
      const ok = await confirmBox(`${label} ${id} ?`,
        action === "arreter" ? "L'ouvrier en cours sera interrompu et son travail non fusionné conservé dans sa branche."
          : "Le ticket sortira du flux de la factory.", label);
      if (!ok) return;
    }
    try {
      await api.action(id, action, note);
      toast(`${label.replace("…", "")} : demande envoyée`, "ok");
      load();
    } catch (e) {
      toast(e.message, "error");
    }
  }

  function askNote() {
    return new Promise((resolve) => {
      const ta = h("textarea", { rows: "6", placeholder: "Ce qui ne va pas : le pilote en fera des tickets de correctif." });
      modal({
        title: `Refuser ${id}`, body: h("div", h("p.muted", "La note est transmise au pilote."), ta),
        actions: [
          { label: "Annuler", onClick: (c) => { c(); resolve(null); } },
          { label: "Refuser", kind: "danger", onClick: (c) => {
            if (!ta.value.trim()) { ta.focus(); return; }
            c(); resolve(ta.value.trim());
          } },
        ],
      });
    });
  }

  /* ---------- Corps ---------- */

  function renderBody() {
    const t = data.ticket;
    fill(bodyBox,
      h("div.section-head", h("h3", "Description"), h("span.spacer"),
        h("button.btn.small", { disabled: locked(t), onclick: startEdit }, "Éditer")),
      t.body.trim() ? md(t.body) : h("div.empty", "Corps vide."));
  }

  function startEdit() {
    editing = true;
    const ta = h("textarea.mono.body-edit", { rows: "24", value: data.ticket.body });
    const save = async () => {
      try {
        const t = await api.patchTicket(id, { body: ta.value });
        data.ticket = t;
        store.putTicket(t);
        toast("Corps enregistré", "ok");
        editing = false;
        renderBody();
      } catch (e) { toast(e.message, "error"); }
    };
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) save();
      if (e.key === "Escape") { e.stopPropagation(); editing = false; renderBody(); }
    });
    fill(bodyBox,
      h("div.section-head", h("h3", "Description"), h("span.muted.small", "Ctrl+Entrée pour enregistrer, Échap pour annuler"), h("span.spacer"),
        h("button.btn.small", { onclick: () => { editing = false; renderBody(); } }, "Annuler"),
        h("button.btn.small.primary", { onclick: save }, "Enregistrer")),
      ta);
    ta.focus();
  }

  /* ---------- Commentaire ---------- */

  function commentForm(att) {
    const ta = h("textarea", { rows: "2", placeholder: "Commentaire pour le pilote (consigne, précision, priorité… Images/vidéos : 📎, 🎥, glisser-déposer ou Ctrl+V)" });
    const send = async () => {
      const text = ta.value.trim();
      const media = att.paths();
      if (!text && !media.length) return;
      const full = media.length ? `${text || "(voir les médias joints)"}\n\nMédias joints : ${media.join(", ")}` : text;
      try {
        await api.comment(id, full, media);
        ta.value = "";
        att.clear();
        toast("Commentaire transmis au pilote", "ok");
        load();
      } catch (e) { toast(e.message, "error"); }
    };
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send(); });
    const wrap = h("div.comment-wrap",
      att.thumbs,
      h("div.comment-form", att.button, att.recordButton, ta, h("button.btn", { onclick: send }, "Commenter")));
    att.bind(wrap);
    return wrap;
  }

  /* ---------- Onglets ---------- */

  function renderTabs() {
    fill(tabBar, ...TABS.map(([k, l]) => {
      const n = k === "runs" ? data.runs.length : k === "history" ? data.history.length : null;
      return h("button.subtab" + (tab === k ? ".active" : ""), { onclick: () => { tab = k; renderTabs(); } },
        l, n ? h("span.count", String(n)) : null);
    }));
    // Le diff n'est rechargé qu'à la demande (bouton « Recharger » ou changement de run).
    const keep = tab === "diff" && tabBody.dataset.tab === "diff" && tabBody.dataset.run === String(diffState.runId);
    if (keep) return;
    tabBody.dataset.tab = tab;
    const scroll = scroller.scrollTop;
    clear(tabBody);
    if (tab === "runs") tabBody.append(renderRuns(data.runs, openKeys));
    else if (tab === "diff") { tabBody.append(renderDiff(data.runs, diffState)); tabBody.dataset.run = String(diffState.runId); }
    else if (tab === "agents") tabBody.append(renderAgents(data.runs));
    else tabBody.append(renderHistory(data.history));
    scroller.scrollTop = scroll;
  }

  return {
    id,
    update(kind) {
      if (kind !== "state" || !data) return;
      const t = store.state.tickets.find((x) => x.id === id);
      const sig = t ? JSON.stringify([t.updated, t.status, t.run]) : "absent";
      if (sig === lastSig) return;
      const first = lastSig === "";
      lastSig = sig;
      if (!first) load();
    },
    unmount() { alive = false; ticketAtt?.destroy(); },
  };
}
