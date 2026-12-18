import { h, fill } from "./ui.js";
import { req } from "./client.js";

export default {
  roles: { correcteur: { label: "Correcteur", desc: "Vérifie la typographie", now: false } },
  buttons: [{ id: "exemple", label: "Charger un exemple", icon: "play", onClick() {
    document.getElementById("texte").value = "  Un premier texte... ";
  } }],
  tabs: [{ id: "edition", label: "Édition", icon: "pen", mount(root, { api }) {
    const input = h("textarea", { id: "texte", rows: 5, placeholder: "Texte à corriger…" });
    const output = h("p", { "aria-live": "polite" });
    fill(root, h("section.panel", h("h2", "Édition"), input,
      h("button.btn.primary", { async onclick() {
        try { output.textContent = (await api.corriger(input.value)).result; }
        catch (error) { output.textContent = error.message; }
      } }, "Corriger"), output));
    return { unmount() {} };
  } }],
  api: { corriger: text => req("POST", "/api/correction", { text, requestId: crypto.randomUUID() }) },
};
