import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import YAML from "yaml";
import type { Manifest } from "./manifest.ts";

export interface Skill { id: string; titre: string; description: string; fichiers: string[]; mots: string[]; contenu: string; source: "usine" | "projet" }

const globRe = (g: string) =>
  new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}$`);

/** En-tête YAML ; s'il est invalide (ex. « : » dans un titre non cité), lecture ligne à ligne « clé: valeur ». */
function parseHead(src: string): Record<string, unknown> {
  try {
    const v = YAML.parse(src) as unknown;
    if (v && typeof v === "object") return v as Record<string, unknown>;
  } catch {}
  const out: Record<string, unknown> = {};
  for (const line of src.split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const raw = line.slice(i + 1).trim();
    if (raw.startsWith("[") && raw.endsWith("]"))
      out[k] = raw.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    else out[k] = raw.replace(/^["']|["']$/g, "");
  }
  return out;
}

export class Skills {
  private byId = new Map<string, Skill>();

  constructor(private readonly m: Pick<Manifest, "root" | "usine">) {
    this.reload();
  }

  reload() {
    this.byId.clear();
    for (const [dir, source] of [[join(this.m.usine, "factory", "skills"), "usine"], [join(this.m.root, "skills"), "projet"]] as const) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
        const text = readFileSync(join(dir, f), "utf8");
        const mm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
        const head = mm ? parseHead(mm[1]) : {};
        const id = basename(f, ".md");
        this.byId.set(id, {
          id,
          titre: String(head.titre ?? id),
          description: String(head.description ?? ""),
          fichiers: Array.isArray(head.fichiers) ? head.fichiers.map(String) : [],
          mots: Array.isArray(head.mots) ? head.mots.map(String) : [],
          contenu: (mm ? mm[2] : text).trim(),
          source,
        });
      }
    }
  }

  list(): Skill[] {
    return [...this.byId.values()];
  }
  get(id: string) {
    return this.byId.get(id);
  }

  /** Catalogue court pour les prompts ({skills}). */
  catalog(): string {
    return this.list().map((s) => `- \`${s.id}\` : ${s.titre}${s.description ? ` — ${s.description}` : ""}`).join("\n");
  }

  /** Skills pertinents pour un ticket : ceux de la spécialité, ceux dont les fichiers ou les mots-clés correspondent. */
  forTicket(base: string[], files: string[], text: string): string[] {
    const out = new Set(base.filter((id) => this.byId.has(id)));
    for (const s of this.list()) {
      if (s.fichiers.some((g) => files.some((f) => globRe(g).test(f)))) out.add(s.id);
      if (s.mots.some((w) => text.includes(w))) out.add(s.id);
    }
    return [...out];
  }

  /** Texte complet de plusieurs skills, pour un brief. */
  render(ids: string[]): string {
    return ids
      .map((id) => this.byId.get(id))
      .filter((s): s is Skill => !!s)
      .map((s) => `<skill id="${s.id}" titre="${s.titre}">\n${s.contenu}\n</skill>`)
      .join("\n\n");
  }

  tool() {
    return defineTool({
      name: "skill",
      description:
        "Charge un skill : un guide vérifié (recettes, pièges). Sans nom : la liste. À lire AVANT d'écrire du code qui touche son sujet.",
      parameters: obj({ nom: opt(str({ description: "Identifiant du skill" })) }),
      execute: async (a) => {
        if (!a.nom) return { output: [{ type: "text" as const, text: `Skills disponibles :\n${this.catalog()}` }] };
        const s = this.byId.get(a.nom.trim());
        if (!s) return { output: [{ type: "text" as const, text: `Skill inconnu : ${a.nom}. Disponibles :\n${this.catalog()}` }], isError: true };
        return { output: [{ type: "text" as const, text: `# ${s.titre}\n\n${s.contenu}` }] };
      },
    });
  }
}
