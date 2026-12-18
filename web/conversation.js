import { researchPanel } from "./research.js";
// Conversations d'agents : vue générique (#/conversation/:cid) et vue Pilote (chat).
import { api, store, openConversationStream } from "./api.js";
import { imageAttacher } from "./images.js";
import { h, clear, fill, append, md, toast, det, fmtTime, fmtTokens, lightbox, confirmBox } from "./ui.js";

const ROLE_LABEL = { doctor: "Doctor", concepteur: "Concepteur", pilote: "Pilote", ouvrier: "Ouvrier", relecteur: "Relecteur" };

function prettyArgs(args) {
  try { return JSON.stringify(JSON.parse(args), null, 2); } catch { return args || ""; }
}
function argsPreview(args) {
  let s = args || "";
  try {
    const o = JSON.parse(args);
    s = Object.entries(o).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join("  ");
  } catch { /* texte brut */ }
  s = s.replace(/\s+/g, " ");
  return s.length > 110 ? s.slice(0, 110) + "…" : s;
}
function tail(text, max = 6000) {
  return text && text.length > max ? "…\n" + text.slice(-max) : text || "";
}
const msgSig = (m) => `${m.at}|${m.role}|${m.text?.length}|${m.thinking?.length}|${m.toolCalls?.length}|${m.videos?.length}|${m.tool?.callId}|${m.tool?.videos?.length}|${m.error?.length}`;

/** Composant de conversation : flux SSE, rendu incrémental, défilement collé en bas. */
export function conversationComponent(cid, { onView, agentLabel, userLabel } = {}) {
  const openKeys = new Set();
  const head = h("div.conv-head");
  const list = h("div.conv-messages");
  const emptyEl = h("div.muted.small", { hidden: true, style: "padding:18px;text-align:center" }, "Conversation vide — écris un message pour commencer.");
  const liveEl = h("div.conv-live");
  const scroll = h("div.conv-scroll", list, emptyEl, liveEl);
  const jump = h("button.btn.small.jump", { hidden: true, onclick: () => { stick = true; toBottom(); } }, "Aller en bas");
  const el = h("div.conv", head, h("div.conv-body", scroll, jump));
  let sigs = [], stick = true, role = "ouvrier";

  const nearBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
  const toBottom = () => { scroll.scrollTop = scroll.scrollHeight; jump.hidden = true; };
  scroll.addEventListener("scroll", () => { stick = nearBottom(); jump.hidden = stick; });

  function apply(view) {
    role = view.role;
    const keepBottom = stick;
    const newSigs = view.messages.map(msgSig);
    const prefixOk = sigs.length <= newSigs.length && sigs.every((s, i) => s === newSigs[i]);
    if (!prefixOk) { clear(list); sigs = []; if (view.messages.length === 0) openKeys.clear(); }
    for (let i = sigs.length; i < view.messages.length; i++) list.append(renderMessage(view.messages[i], i));
    sigs = newSigs;
    emptyEl.hidden = view.messages.length > 0 || view.busy;
    renderLive(view);
    renderHead(view);
    if (keepBottom) toBottom();
    else jump.hidden = false;
    onView?.(view);
  }

  function renderHead(view) {
    fill(head,
      h("span.badge.role-" + view.role, ROLE_LABEL[view.role] || view.role),
      h("strong.conv-title", view.title),
      h("span.mono.muted", `#${view.conversationId}`),
      view.busy ? h("span.busy-dot", "actif") : h("span.muted", "inactif"),
      h("span.spacer"),
      h("span.muted.small", `${view.messages.length} messages · jetons ${fmtTokens(view.usage.input)} entrée / ${fmtTokens(view.usage.output)} sortie`));
  }

  function who(m) {
    if (m.role === "assistant") return agentLabel || ROLE_LABEL[role] || "Assistant";
    if (m.role === "user") return userLabel || (role === "pilote" || role === "concepteur" ? "Humain / usine" : "Consigne");
    if (m.role === "system") return "Système";
    return "Outil";
  }

  function renderMessage(m, i) {
    const meta = h("div.msg-meta", h("span.msg-who", who(m)), h("span.mono.muted", fmtTime(m.at)));
    if (m.role === "tool") {
      const t = m.tool || { name: "outil", isError: false, callId: "" };
      return h("div.msg.tool" + (t.isError ? ".err" : ""),
        det(`m${i}`, openKeys,
          [h("span.mark." + (t.isError ? "ko" : "ok"), t.isError ? "ERREUR" : "résultat"), h("span.mono", t.name),
            h("span.muted.small", summarizeOutput(m.text)),
            t.images?.length ? h("span.muted.small", `${t.images.length} image(s)`) : null,
            t.videos?.length ? h("span.muted.small", `${t.videos.length} vidéo(s)`) : null],
          h("pre.tool-out", tail(m.text)),
          t.images?.length ? h("div.thumbs", t.images.map((u) => h("img.thumb", { src: u, loading: "lazy", onclick: () => lightbox(u) }))) : null,
          t.videos?.length ? h("div.thumbs", t.videos.map((u) => h("video.conv-video", { src: u, controls: true, muted: true, loop: true, playsInline: true }))) : null));
    }
    if (m.role === "system") {
      return h("div.msg.system", det(`m${i}`, openKeys, [h("span.msg-who", "Système"), h("span.muted.small", "instructions de l'agent")], md(m.text)));
    }
    return h("div.msg." + m.role,
      meta,
      m.thinking ? det(`m${i}:th`, openKeys, h("span.muted", "Réflexion"), h("div.thinking", m.thinking)) : null,
      m.text?.trim() ? md(m.text) : null,
      m.videos?.length ? h("div.thumbs", m.videos.map((u) => h("video.conv-video", { src: u, controls: true, muted: true, loop: true, playsInline: true }))) : null,
      m.error ? h("div.error-box", `Erreur modèle : ${m.error}`) : null,
      m.toolCalls?.length ? h("div.toolcalls", m.toolCalls.map((c) => toolCall(c, `m${i}:${c.id}`))) : null);
  }

  function toolCall(c, key) {
    return det(key, openKeys, [h("span.mark.call", "appel"), h("span.mono", c.name), h("span.muted.small.mono", argsPreview(c.args))],
      h("pre.tool-args", prettyArgs(c.args)));
  }

  function renderLive(view) {
    clear(liveEl);
    const live = view.live;
    if (!live) { liveEl.hidden = !view.busy; if (view.busy) liveEl.append(h("div.live-wait", "En attente du modèle…")); return; }
    liveEl.hidden = false;
    append(liveEl, [
      h("div.msg-meta", h("span.msg-who", (agentLabel || ROLE_LABEL[role] || "Assistant")), h("span.busy-dot", "génération en cours")),
      live.thinking ? det("live:th", openKeys, h("span.muted", `Réflexion (${live.thinking.length} car.)`), h("div.thinking", tail(live.thinking, 4000))) : null,
      live.text ? md(live.text) : null,
      live.tools.map((t, k) => h("div.live-tool",
        h("div", h("span.mark.call", "outil"), " ", h("span.mono", t.name), " ", h("span.muted.small.mono", argsPreview(t.args))),
        t.output ? h("pre.tool-out", tail(t.output, 3000)) : h("div.muted.small", "en cours…"))),
    ]);
  }

  fill(list, h("div.muted", "Chargement de la conversation…"));
  sigs = ["__chargement__"];
  api.conversation(cid).then(apply).catch((e) => { fill(list, h("div.error-box", `Conversation ${cid} : ${e.message}`)); });
  const close = openConversationStream(cid, apply);
  const reload = () => api.conversation(cid).then(apply).catch(() => {});
  return { el, destroy: close, reload };
}

function summarizeOutput(text) {
  const first = (text || "").split("\n").find((l) => l.trim()) || "";
  return first.length > 90 ? first.slice(0, 90) + "…" : first;
}

/* ---------- Vue générique ---------- */

export function mountConversationView(root, cid) {
  const conv = conversationComponent(cid);
  root.append(h("div.conv-view",
    h("div.view-head", h("button.btn.ghost.small", { onclick: () => history.back() }, "← Retour"), h("h2", "Conversation d'agent"), h("span.mono.muted", `#${cid}`)),
    conv.el));
  return { unmount: conv.destroy };
}

/* ---------- Vue Pilote ---------- */

export function mountPilot(root) {
  const cid = store.state.factory?.pilot.conversationId;
  if (cid == null) {
    root.append(h("div.pilot-view", h("div.view-head", h("h2", "Pilote")), h("div.empty", "Pas de pilote : aucun projet ouvert.")));
    return {};
  }
  const conv = conversationComponent(cid, { agentLabel: "Pilote" });
  const panel = researchPanel(cid);
  const status = h("span.pilot-status");
  const resetBtn = h("button.btn.ghost.small", { type: "button", title: "Vider le contexte du pilote : nouvelle conversation, tableau de bord et consignes conservés", onclick: resetContext }, "Vider le contexte");

  async function resetContext() {
    if (!(await confirmBox("Vider le chat et le contexte du pilote ?", "Le chat et le contexte repartent de zéro : les messages précédents sont masqués et le pilote oublie les échanges passés. Son tableau de bord (recalculé avant chaque requête), ses consignes et ses outils sont conservés.", "Vider", "warn"))) return;
    try {
      await api.pilotReset();
      await conv.reload();
      toast("Chat et contexte du pilote vidés", "ok");
    } catch (e) {
      toast(e.message, "error");
    }
  }
  const ta = h("textarea", { rows: "3", placeholder: "Écrire au pilote : nouvelle idée, priorité, question… Images/vidéos : 📎, 🎥, glisser-déposer ou Ctrl+V." });
  const btn = h("button.btn.primary", { onclick: send }, "Envoyer");
  const att = imageAttacher("pilote", { recordLabel: "" });
  let sending = false;

  async function send() {
    const text = ta.value.trim();
    const media = att.paths();
    if ((!text && !media.length) || sending) return;
    sending = true;
    btn.disabled = true;
    try {
      // Les chemins vont aussi dans le texte : le pilote peut les citer dans un ticket (et une usine pas encore
      // redémarrée, qui ignore « images », les lui transmet quand même : il les ouvre avec read).
      const assets = att.assets();
      const full = media.length
        ? `${text || "(voir les médias joints)"}\n\nMédias joints : ${media.join(", ")}` +
          (assets.length ? `\nDont assets du projet (commités, à utiliser dans le projet) : ${assets.join(", ")}` : "\n(Pièces jointes de retour, hors du dépôt : ne pas les référencer dans le projet.)")
        : text;
      await api.pilotMessage(full, media);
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
  const composer = h("div.composer", att.button, att.recordButton, ta, btn);
  att.bind(composer);
  ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });

  function renderStatus() {
    const busy = store.state.factory?.pilot.busy;
    fill(status, busy ? h("span.busy-dot", "Le pilote travaille") : h("span.muted", "Le pilote attend"));
  }
  renderStatus();

  root.append(h("div.pilot-view",
    h("div.view-head", h("h2", "Pilote"), h("span.sub", "Peut chercher sur le web. Valide les sources ici avant leur utilisation."), h("span.spacer"), resetBtn, status),
    panel.el, conv.el,
    att.thumbs,
    composer,
    h("div.composer-foot", h("span", h("i.live-dot"), "Photos et vidéos partent en pièce jointe ; 📦 sur une vignette pour en faire un asset du projet."), h("span.spacer"),
      h("span", "Entrée pour envoyer · Maj+Entrée pour un saut de ligne"))));
  return {
    update(kind) { if (kind === "state") renderStatus(); },
    unmount() { panel.destroy(); att.destroy(); conv.destroy(); },
  };
}
