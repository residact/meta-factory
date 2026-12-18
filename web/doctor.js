import { researchPanel } from "./research.js";
import { api } from "./api.js";
import { h, toast } from "./ui.js";
import { conversationComponent } from "./conversation.js";

export function mountDoctor(root) {
  let alive = true, conv, panel;
  const view = h("div.pilot-view", h("div.view-head", h("h2", "Factory Doctor"), h("span.sub", "Lecture seule. Chaque recherche web nécessite ton autorisation.")));
  root.append(view);
  api.doctor().then(({ conversationId }) => {
    if (!alive) return;
    conv = conversationComponent(conversationId, { agentLabel: "Factory Doctor" });
    const input = h("textarea", { rows: "3", placeholder: "Demander une analyse des tickets et des pistes d’amélioration…" });
    const button = h("button.btn.primary", { onclick: send }, "Analyser");
    async function send() {
      const text = input.value.trim();
      if (button.disabled) return;
      button.disabled = true;
      try { await api.doctorMessage(text || "Relis les tickets en détail, en priorité les échecs et les blocages. Propose des améliorations classées par impact."); input.value = ""; }
      catch (e) { toast(e.message, "error"); }
      finally { button.disabled = false; }
    }
    input.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
    panel = researchPanel(conversationId);
    view.append(panel.el, conv.el, h("div.composer", input, button));
  }).catch(e => { if (alive) view.append(h("div.empty", e.message)); });
  return { unmount() { alive = false; panel?.destroy(); conv?.destroy(); } };
}
