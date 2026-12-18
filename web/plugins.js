// Les modules sont choisis côté serveur. Les définitions chargées en dernier surchargent celles du socle.
export const extensions = { tabs: [], buttons: [], roles: {}, api: {}, settings: {} };
let loading;
export function loadPlugins() {
  return loading ??= load();
}
async function load() {
  const entries = document.querySelector("[data-factory-plugins]")?.dataset.factoryPlugins
    ?? await import("./factory-plugins.js").then(m => m.default, () => "");
  const styles = new Set();
  for (const entry of entries.split(" ").filter(Boolean)) {
    const { default: plugin } = await import(new URL(entry, document.baseURI).href);
    for (const key of ["roles", "api", "settings"]) Object.assign(extensions[key], plugin[key]);
    for (const key of ["tabs", "buttons"]) {
      for (const item of plugin[key] ?? []) {
        if (!/^[\w-]+$/.test(item.id)) throw new Error("Identifiant invalide dans " + entry);
        const existing = extensions[key].findIndex(x => x.id === item.id);
        if (existing < 0) extensions[key].push(item);
        else extensions[key][existing] = item;
      }
    }
    for (const href of plugin.styles ?? []) styles.add(href);
  }
  for (const href of styles) {
    document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href }));
  }
  return extensions;
}
