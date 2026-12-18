import { api } from "./api.js";
import { h, fill, toast } from "./ui.js";

export function researchPanel(cid) {
  const el = h("div.web-review", { "aria-live": "polite" });
  let current, busy = false, closed = false;
  async function refresh() {
    if (busy || closed) return;
    busy = true;
    try {
      const item = (await api.research()).find(x => x.cid === cid);
      if (closed || current === item?.id) return;
      current = item?.id;
      if (!item) return fill(el);
      const doctor = item.role === "doctor";
      const buttons = h("div.toolbar.small");
      async function decide(accept) {
        buttons.inert = true;
        try {
          await api.decide(item.id, accept);
          fill(el);
          current = undefined;
        } catch (e) { toast(e.message, "error"); }
        finally { buttons.inert = false; }
      }
      buttons.append(h("button.btn.primary", { onclick: () => decide(true) }, doctor ? "Autoriser cette recherche" : "Valider les sources"),
        h("button.btn", { onclick: () => decide(false) }, "Refuser"));
      fill(el, h("strong", doctor ? "Autorisation web demandée" : "Sources en attente de validation"),
        h("p", item.query), item.sources.map(s => h("p",
          h("a", { href: s.url, target: "_blank", rel: "noopener noreferrer" }, s.title),
          h("br"), h("small.muted", s.url), h("br"), s.content)), buttons);
    } catch (e) { if (!closed) fill(el, e.message); current = null; }
    finally { busy = false; }
  }
  refresh();
  const timer = setInterval(refresh, 3000);
  return { el, destroy() { closed = true; clearInterval(timer); } };
}
