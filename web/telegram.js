// Réglages du bot Telegram (fenêtre Personnel) : jeton, activation, appairage du chat par code, notifications.
// GET/PUT /api/telegram, POST /api/telegram/pair|unlink|test. Le jeton n'est jamais renvoyé par le serveur (masqué).
import { api, isMissingRoute, RESTART_HINT } from "./api.js";
import { h, fill, toast, sectionLabel } from "./ui.js";
import { icon } from "./icons.js";

const NOTIFY = [
  ["testHumain", "Tests humains et fusions à valider", "Un ticket attend ton verdict, ou une question du pilote."],
  ["jalon", "Jalon prêt à valider", "La fiche de test du jalon est complète : tu peux le valider."],
  ["bloque", "Tickets bloqués", "Un ticket a épuisé ses tentatives."],
];

/** Le QR code (SVG produit par le serveur) en image : jamais injecté comme HTML. */
function qrImage(svg) {
  return h("img.tg-qr", { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, alt: "QR code d'appairage Telegram", width: "184", height: "184" });
}

export function mountTelegram(root) {
  let tg = null, busy = false, alive = true, tokenDraft = "", urlDraft = null, err = null;
  const box = h("section.panel.tg");
  root.append(box);

  async function load() {
    try {
      tg = await api.telegram();
      err = null;
    } catch (e) {
      err = isMissingRoute(e) ? `Telegram sera ${RESTART_HINT}.` : e.message;
    }
    if (alive) render();
  }

  async function act(fn, ok) {
    if (busy) return;
    busy = true;
    render();
    try {
      tg = await fn();
      if (ok) toast(ok, "ok");
    } catch (e) {
      toast(e.message, "error");
    } finally {
      busy = false;
      if (alive) render();
    }
  }

  function render() {
    if (err && !tg) return fill(box, sectionLabel("Telegram"), h("div.muted.small", err));
    if (!tg) return fill(box, sectionLabel("Telegram"), h("div.muted.small", "Chargement…"));
    const status = !tg.configured ? h("span.tg-status", h("i.dot"), "non configuré")
      : !tg.enabled ? h("span.tg-status", h("i.dot"), "désactivé")
      : tg.error ? h("span.tg-status.err", h("i.dot"), tg.error)
      : h("span.tg-status.ok", h("i.dot"), `en ligne ${tg.bot ?? ""}`);

    const tokenInput = h("input", { type: "password", autocomplete: "off", value: tokenDraft,
      placeholder: tg.token ? `jeton enregistré (${tg.token})` : "123456789:AA…",
      oninput: (e) => (tokenDraft = e.target.value) });
    const urlInput = h("input", { type: "url", value: urlDraft ?? tg.uiUrl, oninput: (e) => (urlDraft = e.target.value) });

    const pairing = tg.pairing;
    const left = pairing ? Math.max(0, Math.round((new Date(pairing.until) - Date.now()) / 1000)) : 0;

    fill(box,
      h("div.tg-head", icon("send2", 18), h("h3", "Telegram"), status, h("span.spacer"),
        h("label.switch", { title: tg.configured ? "" : "Enregistre d'abord un jeton" },
          h("input", { type: "checkbox", checked: tg.enabled, disabled: busy || !tg.configured,
            onchange: (e) => act(() => api.putTelegram({ enabled: e.target.checked }), e.target.checked ? "Bot activé" : "Bot désactivé") }),
          h("span", tg.enabled ? "Activé" : "Désactivé"))),
      h("p.muted.small", "Parle au pilote depuis ton téléphone (texte et photos, il te répond dans le chat) et reçois une notification dès qu'une validation humaine t'attend."),

      h("div.tg-grid",
        h("div.field",
          h("span.field-label", "Jeton du bot"),
          h("div.tg-row", tokenInput,
            h("button.btn", { type: "button", disabled: busy || !tokenDraft.trim(),
              onclick: () => act(async () => { const r = await api.putTelegram({ token: tokenDraft.trim(), enabled: true }); tokenDraft = ""; return r; }, "Jeton vérifié et enregistré") }, "Enregistrer"),
            tg.configured ? h("button.btn.ghost", { type: "button", disabled: busy, title: "Oublier le jeton",
              onclick: () => act(() => api.putTelegram({ token: null, enabled: false }), "Jeton supprimé") }, "Supprimer") : null),
          h("span.hint", "Sur Telegram : ouvre @BotFather, envoie /newbot, choisis un nom ; il te donne le jeton. Il est gardé hors des dépôts (.usine/telegram.json).")),

        h("div.field",
          h("span.field-label", "Chat relié"),
          tg.chat
            ? h("div.tg-row", h("span.tg-chat", icon("chat", 14), tg.chat.name),
              h("button.btn", { type: "button", disabled: busy, onclick: () => act(() => api.telegramTest(), "Message d'essai envoyé") }, "Envoyer un test"),
              h("button.btn.ghost", { type: "button", disabled: busy, onclick: () => act(() => api.telegramUnlink(), "Chat délié") }, "Délier"))
            : pairing
              ? h("div.tg-pair",
                pairing.qr ? h("div.tg-qr-wrap",
                  qrImage(pairing.qr),
                  h("div.tg-qr-text",
                    h("strong", "Scanne avec ton téléphone"),
                    h("div.small", "L'appareil photo ouvre ", h("b", tg.bot), " dans Telegram : appuie sur ", h("b", "Démarrer"), ", c'est relié."),
                    pairing.link ? h("a.link.small", { href: pairing.link, target: "_blank", rel: "noopener" }, "ou ouvre le lien sur cet ordinateur") : null,
                    h("div.muted.small.tg-manual", "Sinon, envoie au bot : ", h("code", `/start ${pairing.code}`),
                      h("button.btn.small.ghost", { type: "button", onclick: () => { navigator.clipboard?.writeText(`/start ${pairing.code}`); toast("Copié", "ok"); } }, "Copier"))))
                  : h("div.tg-code", h("span", "Envoie à ", h("b", tg.bot ?? "ton bot"), " :"), h("code", `/start ${pairing.code}`),
                    h("button.btn.small", { type: "button", onclick: () => { navigator.clipboard?.writeText(`/start ${pairing.code}`); toast("Copié", "ok"); } }, "Copier")),
                h("div.muted.small", h("span.tg-wait"), `En attente du scan… (expire dans ${Math.floor(left / 60)} min ${String(left % 60).padStart(2, "0")} s)`))
              : h("div.tg-row",
                h("button.btn.primary", { type: "button", disabled: busy || !tg.enabled || !!tg.error, onclick: () => act(() => api.telegramPair()) }, "Relier mon chat"),
                h("span.muted.small", tg.enabled ? "Un code à envoyer au bot ; seul ce chat sera accepté." : "Active le bot d'abord."))),

        h("div.field",
          h("span.field-label", "Me prévenir pour"),
          h("div.tg-checks", NOTIFY.map(([k, label, help]) => h("label.check", { title: help },
            h("input", { type: "checkbox", checked: !!tg.notify?.[k], disabled: busy,
              onchange: (e) => act(() => api.putTelegram({ notify: { [k]: e.target.checked } })) }),
            h("span", label))))),

        h("div.field",
          h("span.field-label", "Adresse de l'interface (liens des notifications)"),
          h("div.tg-row", urlInput,
            h("button.btn", { type: "button", disabled: busy || !urlDraft || urlDraft === tg.uiUrl,
              onclick: () => act(async () => { const r = await api.putTelegram({ uiUrl: urlDraft }); urlDraft = null; return r; }, "Adresse enregistrée") }, "Enregistrer")))),

      h("div.tg-help.small",
        h("b", "Dans le chat : "), h("code", "/etat"), " état de la factory · ", h("code", "/tests"), " ce qui t'attend · ",
        h("code", "/pause"), " · ", h("code", "/reprendre"), " · tout autre message ou photo va au pilote."));
  }

  // Pendant un appairage : on surveille l'arrivée du chat (et on rafraîchit le compte à rebours).
  const timer = setInterval(() => {
    if (!alive || busy || box.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
    if (tg?.pairing) load();
  }, 3000);

  load();
  return { unmount() { alive = false; clearInterval(timer); } };
}
