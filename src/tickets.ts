// Tickets : un fichier Markdown par ticket dans tickets/, en-tête YAML + sections. Source de vérité du contenu et du
// statut ; lisibles par les agents, par l'humain et par git. Les éditions faites hors de l'usine (éditeur, git pull)
// sont détectées par sondage.
import { EventEmitter } from "node:events";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import YAML from "yaml";
import type { Manifest } from "./manifest.ts";

export const STATUSES = [
  { id: "brouillon", label: "Brouillon", color: "#6b7280" },
  { id: "pret", label: "Prêt", color: "#3b82f6" },
  { id: "en_cours", label: "En cours", color: "#f59e0b" },
  { id: "verification", label: "Vérification", color: "#a855f7" },
  { id: "revue", label: "Revue", color: "#ec4899" },
  { id: "test_humain", label: "Test humain", color: "#14b8a6" },
  { id: "bloque", label: "Bloqué", color: "#ef4444" },
  { id: "termine", label: "Terminé", color: "#22c55e" },
  { id: "abandonne", label: "Abandonné", color: "#374151" },
] as const;
export type TicketStatus = (typeof STATUSES)[number]["id"];
/** Statuts que seule l'usine pose (un ticket y est « dans l'usine »). */
export const FACTORY_STATUSES: TicketStatus[] = ["en_cours", "verification", "revue"];

export type TicketAssignee = "pilote" | "ouvrier" | "humain" | "externe" | `externe:${string}` | null;

export function isExternalAssignee(a: unknown): a is "externe" | `externe:${string}` {
  return typeof a === "string" && (a === "externe" || /^externe:[a-z0-9._-]{1,40}$/i.test(a));
}

export function normalizeExternalAssignee(agent?: string | null): "externe" | `externe:${string}` {
  const s = (agent ?? "").trim().toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s ? `externe:${s}` : "externe";
}

export interface Ticket {
  id: string;
  title: string;
  status: TicketStatus;
  type: string;
  priority: 1 | 2 | 3;
  milestone: string | null;
  labels: string[];
  depends: string[];
  files: string[];
  parent: string | null;
  thinking: "low" | "medium" | "high" | null;
  captures: string[];
  attempts: number;
  assignee: TicketAssignee;
  created: string;
  updated: string;
  body: string;
  path: string;
}

export type TicketPatch = Partial<Omit<Ticket, "id" | "path" | "created" | "updated">>;

const FIELDS: (keyof Ticket)[] = [
  "id", "title", "status", "type", "priority", "milestone", "labels", "depends", "files", "parent", "thinking",
  "captures", "attempts", "assignee", "created", "updated",
];

const slug = (s: string) =>
  s.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");

function parse(path: string, text: string, root: string): Ticket {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${relative(root, path)} : en-tête YAML absent`);
  const h = (YAML.parse(m[1]) ?? {}) as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : []);
  const status = String(h.status ?? "brouillon") as TicketStatus;
  return {
    id: String(h.id ?? ""),
    title: String(h.title ?? "(sans titre)"),
    status: STATUSES.some((s) => s.id === status) ? status : "brouillon",
    type: String(h.type ?? "code"),
    priority: ([1, 2, 3].includes(Number(h.priority)) ? Number(h.priority) : 2) as 1 | 2 | 3,
    milestone: h.milestone ? String(h.milestone) : null,
    labels: list(h.labels),
    depends: list(h.depends),
    files: list(h.files),
    parent: h.parent ? String(h.parent) : null,
    thinking: ["low", "medium", "high"].includes(String(h.thinking)) ? (h.thinking as "low") : null,
    captures: list(h.captures),
    attempts: Number(h.attempts ?? 0) || 0,
    assignee: (["pilote", "ouvrier", "humain"].includes(String(h.assignee))
      ? (String(h.assignee) as TicketAssignee)
      : isExternalAssignee(h.assignee)
        ? h.assignee
        : null),
    created: String(h.created ?? nowIso()),
    updated: String(h.updated ?? nowIso()),
    body: m[2].replace(/^\n+/, ""),
    path: relative(root, path),
  };
}

function serialize(t: Ticket): string {
  const header: Record<string, unknown> = {};
  for (const k of FIELDS) header[k] = t[k];
  return `---\n${YAML.stringify(header, { lineWidth: 0 }).trimEnd()}\n---\n\n${t.body.trimEnd()}\n`;
}

export class TicketStore extends EventEmitter {
  private tickets = new Map<string, Ticket>();
  private mtimes = new Map<string, number>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly m: Pick<Manifest, "root" | "tickets">, readonly template = "") {
    super();
    mkdirSync(m.tickets.dir, { recursive: true });
    this.scan(true);
  }

  list(): Ticket[] {
    return [...this.tickets.values()].sort((a, b) => a.id.localeCompare(b.id, "fr", { numeric: true }));
  }

  get(id: string): Ticket | undefined {
    return this.tickets.get(id.toUpperCase());
  }

  require(id: string): Ticket {
    const t = this.get(id);
    if (!t) throw new Error(`Ticket inconnu : ${id}`);
    return t;
  }

  /** Surveille tickets/ toutes les 1,5 s : nouveaux fichiers, éditions externes, suppressions. */
  watch() {
    this.timer = setInterval(() => this.scan(false), 1500);
  }

  close() {
    clearInterval(this.timer);
  }

  /** Recharge intégralement tickets/ depuis le disque sans émettre d'événements « created » (après un rollback git). */
  reload() {
    this.tickets.clear();
    this.mtimes.clear();
    mkdirSync(this.m.tickets.dir, { recursive: true });
    this.scan(true);
    this.emit("changed");
  }

  private scan(initial: boolean) {
    const seen = new Set<string>();
    for (const name of readdirSync(this.m.tickets.dir)) {
      if (!name.endsWith(".md")) continue;
      const path = join(this.m.tickets.dir, name);
      const mtime = statSync(path).mtimeMs;
      seen.add(path);
      if (this.mtimes.get(path) === mtime) continue;
      this.mtimes.set(path, mtime);
      try {
        const t = parse(path, readFileSync(path, "utf8"), this.m.root);
        if (!t.id) continue;
        const before = this.tickets.get(t.id);
        this.tickets.set(t.id, t);
        if (!initial) this.emit(before ? "external" : "created", t, before);
      } catch (e) {
        this.emit("invalid", path, String(e));
      }
    }
    for (const [path] of this.mtimes)
      if (!seen.has(path)) {
        this.mtimes.delete(path);
        for (const [id, t] of this.tickets) if (join(this.m.root, t.path) === path) this.tickets.delete(id);
      }
    if (!initial) this.emit("changed");
  }

  private write(t: Ticket) {
    const path = join(this.m.root, t.path);
    writeFileSync(`${path}.tmp`, serialize(t));
    renameSync(`${path}.tmp`, path);
    this.mtimes.set(path, statSync(path).mtimeMs);
    this.tickets.set(t.id, t);
    this.emit("changed");
  }

  nextId(): string {
    const n = Math.max(0, ...[...this.tickets.keys()].map((id) => Number(id.split("-").pop()) || 0)) + 1;
    return `${this.m.tickets.prefix}-${String(n).padStart(4, "0")}`;
  }

  create(input: TicketPatch & { title: string }, by: string): Ticket {
    const id = this.nextId();
    const now = nowIso();
    const t: Ticket = {
      id,
      title: input.title.trim(),
      status: input.status ?? "brouillon",
      type: input.type ?? "code",
      priority: input.priority ?? 2,
      milestone: input.milestone ?? null,
      labels: input.labels ?? [],
      depends: (input.depends ?? []).map((d) => d.toUpperCase()),
      files: input.files ?? [],
      parent: input.parent ?? null,
      thinking: input.thinking ?? null,
      captures: input.captures ?? [],
      attempts: 0,
      assignee: input.assignee ?? null,
      created: now,
      updated: now,
      body: input.body?.trim() ? input.body : this.template,
      path: relative(this.m.root, join(this.m.tickets.dir, `${id}-${slug(input.title) || "ticket"}.md`)),
    };
    this.validate(t);
    this.write(t);
    this.appendJournal(id, by, "ticket créé");
    this.emit("created", this.require(id), undefined, by);
    return this.require(id);
  }

  update(id: string, patch: TicketPatch, by: string, note?: string): Ticket {
    const before = this.require(id);
    const t: Ticket = { ...before, ...patch, id: before.id, path: before.path, created: before.created, updated: nowIso() };
    if (patch.depends) t.depends = patch.depends.map((d) => d.toUpperCase());
    this.validate(t);
    this.write(t);
    if (patch.status && patch.status !== before.status)
      this.appendJournal(id, by, `statut ${before.status} → ${patch.status}${note ? ` : ${note}` : ""}`);
    else if (note) this.appendJournal(id, by, note);
    return this.require(id);
  }

  /** Ajoute une ligne datée à la section « Journal » du ticket (créée si absente). */
  appendJournal(id: string, who: string, text: string) {
    const t = this.require(id);
    const stamp = new Date().toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
    const line = `- ${stamp} · ${who} · ${text.replace(/\n+/g, " ").slice(0, 600)}`;
    const body = /^## Journal\s*$/m.test(t.body) ? `${t.body.trimEnd()}\n${line}\n` : `${t.body.trimEnd()}\n\n## Journal\n${line}\n`;
    this.write({ ...t, body, updated: nowIso() });
  }

  private validate(t: Ticket) {
    if (!t.title) throw new Error("Titre obligatoire");
    if (!this.m.tickets.types.some((x) => x.id === t.type)) throw new Error(`Type inconnu : ${t.type}`);
    if (t.milestone && !this.m.tickets.milestones.some((x) => x.id === t.milestone)) throw new Error(`Jalon inconnu : ${t.milestone}`);
    for (const d of t.depends) if (d === t.id) throw new Error("Un ticket ne peut pas dépendre de lui-même");
    for (const f of t.files) if (f.startsWith("/") || f.includes("..")) throw new Error(`Chemin interdit : ${f}`);
  }

  /** Dépendances pas encore terminées. */
  blockedBy(t: Ticket): string[] {
    return t.depends.filter((d) => this.get(d)?.status !== "termine");
  }
}

export function renderBody(a: {
  contexte: string; contrats: string; comportement: string[]; contraintes: string[]; criteres: string[];
  tests: string[]; pieces_jointes: string[];
}) {
  const list = (xs: string[], prefix = "- ") => xs.map((x) => `${prefix}${x}`).join("\n");
  return `## Contexte
${a.contexte}

## Contrats
${a.contrats}

## Comportement attendu
${a.comportement.map((x, i) => `${i + 1}. ${x.replace(/^\s*\d+[.)]\s*/, "")}`).join("\n")}

## Contraintes
${list(a.contraintes)}

## Critères d'acceptation
${list(a.criteres, "- [ ] ")}

## Tests attendus
${list(a.tests)}

## Pièces jointes
${list(a.pieces_jointes) || "- (aucune)"}
`;
}
