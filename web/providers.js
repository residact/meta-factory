import { h } from "./ui.js";
import { accountActions } from "./provider-login.js";

export function providerTabs(active, select) {
  return h("div.seg.provider-tabs", [["roles", "Rôles"], ["providers", "Provider"]].map(([key, title]) =>
    h("button", { type: "button", class: active === key ? "on" : "", "aria-pressed": String(active === key),
      onclick: () => select(key) }, title)));
}

function addServer(providers, add) {
  const type = h("select", h("option", { value: "local" }, "Local"), h("option", { value: "api" }, "API compatible OpenAI"));
  const id = h("input", { placeholder: "ex. calcul", required: true, maxlength: 48, pattern: "[a-z][a-z0-9_\\-]*", "aria-label": "Identifiant du provider" });
  const url = h("input", { type: "url", required: true, placeholder: "http://localhost:8000/v1", "aria-label": "URL du provider" });
  const error = h("span.warn-text");
  const hint = h("p.muted.small", "Serveur compatible OpenAI avec un catalogue /models.");
  type.onchange = () => {
    url.placeholder = type.value === "api" ? "https://api.example.org/v1" : "http://localhost:8000/v1";
    hint.textContent = type.value === "api"
      ? "Pour une API privée, indiquez le nom de la variable de clé dans models.providers.<id>.api_key_env du fichier usine.yaml."
      : "Serveur compatible OpenAI avec un catalogue /models.";
  };
  return h("section.provider-custom", h("h3", "Ajouter un serveur"),
    h("form.provider-add", { onsubmit: e => {
      e.preventDefault();
      if (providers.some(p => p.id === id.value)) { error.textContent = "Cet identifiant existe déjà."; return; }
      add(id.value, url.value.trim(), type.value);
    } }, h("label", "Type", type), h("label", "Identifiant", id), h("label", "URL", url),
      h("button.btn", { type: "submit" }, "Ajouter"), error), hint);
}

function roleRow(role, config, label, providers, change, i) {
  const provider = providers.find(p => p.id === config.provider);
  const models = provider?.models ?? [];
  const list = "provider-model-" + i;
  const select = h("select", { "aria-label": "Provider · " + label, value: config.provider,
    onchange: e => {
      const next = providers.find(p => p.id === e.target.value);
      change(role, { provider: next.id, model: next.models.includes(config.model) ? config.model : next.models[0] ?? config.model });
    } }, providers.map(p => h("option", { value: p.id }, p.label ?? p.id)));
  const attrs = { value: config.model, "aria-label": "Modèle · " + label };
  return h("div.provider-row", h("strong", label), select,
    provider?.native
      ? h("select", { ...attrs, onchange: e => change(role, { model: e.target.value }, false) },
        [...new Set([...models, config.model])].map(m => h("option", { value: m }, m)))
      : h("input", { ...attrs, list, oninput: e => change(role, { model: e.target.value }, false) }),
    provider?.native ? null : h("datalist", { id: list }, models.map(m => h("option", { value: m }))),
    h("span.small" + (provider?.ok ? ".muted" : ".warn-text"), provider?.ok ? provider.endpoint : provider?.error || "En attente d’enregistrement"));
}

export function providerPanel({ providers, roles, labels, change, add, refresh }) {
  return h("section.provider-panel.panel",
    h("h3", "Provider par rôle"),
    !providers.some(p => p.native !== undefined)
      ? h("p.warn-text", "Redémarrez le serveur de la factory pour activer GitHub Copilot, OpenAI Codex et les autres fournisseurs API.") : null,
    h("p.muted", "Choisissez le fournisseur et le modèle, puis enregistrez. Le contexte de chaque rôle est envoyé au fournisseur choisi."),
    Object.entries(roles).map(([role, config], i) => roleRow(role, config, labels[role]?.label ?? role, providers, change, i)),
    h("h3", "Comptes et serveurs"),
    h("div.provider-grid", providers.map(p => h("article.provider-status",
      h("div.provider-title", h("b", p.label ?? p.id), h("span.badge", p.type === "oauth" ? "OAuth" : p.type === "api" ? "API" : "Local")),
      h("span.mono.small.muted", p.endpoint),
      h(p.ok ? "span.small" : "span.small.warn-text", p.ok ? (p.native ? "Configuré · " : "") + p.models.length + " modèle(s)" : p.error || "À vérifier après enregistrement"),
      p.native && refresh && !p.demo ? accountActions(p, refresh) : null))),
    add ? addServer(providers, add) : null);
}
