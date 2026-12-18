import { existsSync, readFileSync } from "node:fs";
import { join, resolve, isAbsolute } from "node:path";

export interface Resources { root: string; usine: string; pluginRoots?: readonly string[] }

function files(m: Resources, path: string) {
  const bases = [m.root, join(m.usine, "factory"), ...m.pluginRoots ?? [], resolve(import.meta.dirname, "..")];
  const candidates = isAbsolute(path) ? [path] : bases.map(base => resolve(base, path));
  return [...new Set(candidates)].filter(existsSync);
}

export function resolveAsset(m: Resources, path: string): string | null {
  return files(m, path)[0] ?? null;
}

export function loadPrompt(m: Resources, path: string): string {
  const candidates = files(m, path);
  function render(i: number): string {
    if (!candidates[i]) throw new Error(`Prompt ${i ? "parent " : ""}introuvable : ${path}`);
    const value = readFileSync(candidates[i], "utf8").trim();
    if (!value.includes("{{super}}")) return value;
    const parent = render(i + 1);
    return value.replaceAll("{{super}}", () => parent);
  }
  return render(0);
}
