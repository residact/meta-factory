// Surface légère pour une factory qui ne consomme pas le tableau de bord de production.
import { h, fill } from "./ui.js";
import { req, store } from "./client.js";
import { loadPlugins } from "./plugins.js";

const { tabs, buttons, roles, api } = await loadPlugins();
const root = document.getElementById("main");
const nav = document.getElementById("tabs");
const links = document.getElementById("links");
document.getElementById("conn").hidden = true;
let current;
for (const tab of tabs) nav.append(h("a", { href: "#/" + tab.id }, tab.label));
nav.append(h("a", { href: "#/personnel" }, "Personnel"));
function render() {
  current?.unmount?.();
  current = null;
  fill(root);
  fill(links);
  const [path, query] = location.hash.slice(2).split("?");
  const [id, arg] = path.split("/");
  if (id === "personnel") {
    const panel = h("section.panel", h("h2", "Personnel"));
    root.append(panel);
    req("GET", "/api/personnel").then(list => {
      for (const role of list) panel.append(h("p", h("strong", roles[role.id]?.label ?? role.id),
        " · ", roles[role.id]?.desc ?? "", " · ", role.tools.join(", ")));
    }).catch(error => panel.append(h("p", error.message)));
    return;
  }
  for (const button of buttons) links.append(h("button.btn", {
    type: "button", onclick: event => button.onClick(event, { api, store }),
  }, button.label));
  const tab = tabs.find(item => item.id === id) ?? tabs[0];
  current = tab?.mount(root, { arg, query: new URLSearchParams(query), api, store });
}
window.addEventListener("hashchange", render);
render();
