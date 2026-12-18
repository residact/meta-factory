import { h, fill, modal, toast, confirmBox } from "./ui.js";

async function accountRequest(provider, action, key, signal, notify) {
  const res = await fetch("/api/staff/providers/" + encodeURIComponent(provider.id) + "/" + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal,
    body: JSON.stringify(key ? { key } : {}),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || "Connexion indisponible");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (buffer + value).split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.type === "done") return;
      if (event.type === "failed") throw new Error("Échec de la connexion. Vérifiez le compte et réessayez.");
      notify(event);
    }
  }
  throw new Error("Connexion interrompue");
}

export function accountActions(provider, refresh) {
  const oauth = provider.type === "oauth";
  const label = provider.label;
  function connect() {
    const controller = new AbortController();
    const status = h("div.provider-message", { "aria-live": "polite" });
    const key = h("input", { type: "password", required: true, autocomplete: "off", placeholder: provider.env });
    const submit = h("button.btn.primary", { type: "submit" }, "Enregistrer la clé");
    const start = async () => {
      if (submit.disabled) return;
      submit.disabled = true;
      fill(status, "Connexion en cours…");
      try {
        const request = accountRequest(provider, "login", key.value.trim(), controller.signal, event => {
          if (event.type === "device") fill(status,
            h("p", "Ouvrez le site officiel et saisissez ce code pour autoriser la factory."),
            h("code.provider-code", event.code),
            h("a.btn.primary", { href: event.url, target: "_blank", rel: "noopener noreferrer" }, "Ouvrir " + label),
            h("p.muted.small", "Gardez cette fenêtre ouverte pendant la validation."));
        });
        key.value = "";
        await request;
        close();
        toast("Compte enregistré pour " + label, "ok");
        await refresh();
      } catch (e) {
        if (!controller.signal.aborted) fill(status, h("p.warn-text", e.message));
        submit.disabled = false;
      }
    };
    const close = modal({
      title: label,
      body: h("div.provider-account",
        h("p", "Ce compte sera utilisé par les projets de cette usine. Les identifiants sont enregistrés sur le serveur local."),
        oauth ? null : h("form", { onsubmit: e => { e.preventDefault(); void start(); } },
          h("label", "Clé API", key), submit, h("p.muted.small", "Variable d’environnement possible · " + provider.env)),
        status),
      onClose: () => controller.abort(),
      actions: [{ label: "Fermer", onClick: c => c() }],
    });
    if (oauth) void start();
  }
  async function disconnect() {
    if (!await confirmBox("Déconnecter " + label, "Le compte enregistré sera retiré pour cette usine. Les variables d’environnement restent actives.", "Déconnecter")) return;
    try {
      await accountRequest(provider, "logout");
      await refresh();
    } catch (e) { toast(e.message, "error"); }
  }
  return h("div.provider-actions",
    h("button.btn.small", { type: "button", onclick: connect }, oauth ? (provider.ok ? "Reconnecter" : "Se connecter") : (provider.ok ? "Changer la clé" : "Saisir une clé")),
    provider.stored ? h("button.btn.small.ghost", { type: "button", onclick: disconnect }, "Déconnecter") : null);
}
