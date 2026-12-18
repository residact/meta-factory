// Le hub : la factory est générique, chaque projet est un dépôt git séparé, créé à partir de
// template/. Le registre des projets est dans <usine>/.usine/projets.json. Un seul projet est ouvert à la fois (une base
// durable, un pilote, des ouvriers) ; changer de projet ferme proprement la factory courante (ses runs reprendront).
import { EventEmitter } from "node:events";
import {
  closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { expandVars, type Manifest } from "./config.ts";
import { run } from "./util.ts";

export function manifestPath(dir: string) {
  const preferred = join(dir, "factory.yaml");
  return existsSync(preferred) ? preferred : join(dir, "usine.yaml");
}

export interface ProjectEntry { slug: string; name: string; description: string; dir: string; createdAt: number; phase: string | null }
interface Registry { projets: ProjectEntry[]; actif: string | null }

export interface ProjectFactory {
  phase: string;
  paused: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
  setPaused(value: boolean): Promise<void>;
}

export interface HubOptions<M extends Manifest, F extends ProjectFactory> {
  root: string;
  projectsDir: string;
  paused: boolean;
  loadManifest(file: string): M;
  createFactory(manifest: M): F;
}

const TEXT = new Set([".md", ".yaml", ".yml", ".js", ".mjs", ".html", ".css", ".sculta", ".json", ".sh", ""]);
const GIT_ID = "-c user.name=Usine -c user.email=usine@localhost -c commit.gpgsign=false";

export const slugify = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "projet";

function lock(dir: string) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "usine.lock");
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, "utf8").trim());
    let alive = false;
    try {
      if (pid && pid !== process.pid) process.kill(pid, 0);
      alive = !!pid && pid !== process.pid;
    } catch {}
    if (alive) throw new Error(`Une factory tourne déjà sur ce projet (pid ${pid}). Arrête-la d'abord.`);
    unlinkSync(file);
  }
  closeSync(openSync(file, "wx"));
  writeFileSync(file, String(process.pid));
  return () => {
    try {
      unlinkSync(file);
    } catch {}
  };
}

export class Hub<M extends Manifest, F extends ProjectFactory> extends EventEmitter {
  current: F | null = null;
  private unlock: (() => void) | null = null;
  private switching: Promise<unknown> = Promise.resolve();

  private readonly registry: string;
  constructor(private readonly opts: HubOptions<M, F>) {
    super();
    this.registry = process.env.FACTORY_REGISTRE ?? process.env.USINE_REGISTRE ?? join(opts.root, ".usine", "projets.json");
    this.setMaxListeners(100);
  }

  private read(): Registry {
    if (!existsSync(this.registry)) return { projets: [], actif: null };
    return JSON.parse(readFileSync(this.registry, "utf8")) as Registry;
  }
  private write(r: Registry) {
    mkdirSync(dirname(this.registry), { recursive: true });
    writeFileSync(this.registry, `${JSON.stringify(r, null, 2)}\n`);
  }

  list(): (ProjectEntry & { actif: boolean; present: boolean })[] {
    const r = this.read();
    return r.projets.map((p) => ({
      ...p,
      phase: this.current && p.slug === r.actif ? this.current.phase : p.phase,
      actif: !!this.current && p.slug === r.actif,
      present: existsSync(manifestPath(p.dir)),
    }));
  }

  get activeSlug(): string | null {
    return this.current ? this.read().actif : null;
  }

  /** Crée le dépôt d'un nouveau projet à partir du gabarit, et l'enregistre. */
  async create(o: { name: string; description?: string; dir?: string; references?: string[] }): Promise<ProjectEntry> {
    const name = o.name.trim();
    if (!name) throw new Error("Nom du projet obligatoire.");
    const reg = this.read();
    let slug = slugify(name);
    for (let i = 2; reg.projets.some((p) => p.slug === slug); i++) slug = `${slugify(name)}-${i}`;
    const dir = resolve((o.dir?.trim() || join(this.opts.projectsDir, slug)).replace(/^~(?=\/|$)/, homedir()));
    if (existsSync(dir) && readdirSync(dir).length) throw new Error(`Le dossier ${dir} existe et n'est pas vide.`);
    for (const ref of o.references ?? []) if (!existsSync(resolve(ref))) throw new Error(`Document de référence introuvable : ${ref}`);

    // 1. Gabarit, avec ses variables remplies.
    mkdirSync(dir, { recursive: true });
    cpSync(join(this.opts.root, "template"), dir, { recursive: true });
    const assistance = resolve(import.meta.dirname, "../assistance");
    cpSync(assistance, dir, { recursive: true, force: false });
    cpSync(join(assistance, ".agents/skills"), join(dir, ".claude/skills"), { recursive: true, force: false });
    const vars: Record<string, string> = {
      "{{NOM}}": name.replace(/"/g, "'"),
      "{{DESCRIPTION}}": (o.description ?? "").trim().replace(/"/g, "'").replace(/\n+/g, " "),
      "{{SLUG}}": slug,
      "{{USINE}}": this.opts.root,
    };
    const fillDir = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        const st = lstatSync(p);
        if (st.isDirectory()) fillDir(p);
        else if (st.isFile() && TEXT.has(extname(f))) {
          const s = readFileSync(p, "utf8");
          if (s.includes("{{")) writeFileSync(p, Object.entries(vars).reduce((acc, [k, v]) => acc.replaceAll(k, v), s));
        }
      }
    };
    fillDir(dir);

    // 2. Documents de référence fournis (pré-remplissent l'entretien de conception).
    for (const ref of o.references ?? []) {
      const src = resolve(ref);
      cpSync(src, join(dir, "docs", "reference", basename(src)), { recursive: true });
    }

    // 3. Liens vers l'outillage (comme dans un worktree), puis dépôt git et premier commit.
    const m = this.opts.loadManifest(manifestPath(dir));
    for (const cmd of m.workspace.prepare) {
      const r = await run(expandVars(cmd, m, dir), { cwd: dir, timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(`préparation : ${cmd} → ${r.out.trim().slice(-300)}`);
    }
    for (const cmd of ["git init -q -b main", "git add -A", `git ${GIT_ID} commit -q -m ${JSON.stringify(`Nouveau projet « ${name} » (gabarit de la factory)`)}`]) {
      const r = await run(cmd, { cwd: dir, timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(`${cmd} → ${r.out.trim().slice(-300)}`);
    }

    const entry: ProjectEntry = { slug, name, description: o.description?.trim() ?? "", dir, createdAt: Date.now(), phase: "conception" };
    reg.projets.push(entry);
    this.write(reg);

    return entry;
  }

  /** Ouvre un projet (ferme le précédent). */
  open(slug: string): Promise<F> {
    const next = this.switching.then(() => this.doOpen(slug));
    this.switching = next.catch(() => {});
    return next;
  }

  private async doOpen(slug: string): Promise<F> {
    const reg = this.read();
    const p = reg.projets.find((x) => x.slug === slug);
    if (!p) throw new Error(`Projet inconnu : ${slug}`);
    if (this.current && reg.actif === slug) return this.current;
    const file = manifestPath(p.dir);
    if (!existsSync(file)) throw new Error(`factory.yaml ou usine.yaml introuvable dans ${p.dir}`);
    const m = this.opts.loadManifest(file);
    await this.closeCurrent();
    this.unlock = lock(m.factory.data);
    try {
      const f = this.opts.createFactory(m);
      await f.open();
      if (this.opts.paused && !f.paused) await f.setPaused(true);
      this.current = f;
    } catch (e) {
      this.unlock();
      this.unlock = null;
      throw e;
    }
    reg.actif = slug;
    this.write(reg);
    this.emit("switched", this.current);
    return this.current;
  }

  private async closeCurrent() {
    const f = this.current;
    if (!f) return;
    const reg = this.read();
    const p = reg.projets.find((x) => x.slug === reg.actif);
    if (p) {
      p.phase = f.phase;
      this.write(reg);
    }
    this.current = null;
    this.emit("switched", null);
    await f.close().catch((e) => console.error(e));
    this.unlock?.();
    this.unlock = null;
  }

  /** Ajoute un projet existant (dossier contenant un usine.yaml) au registre. */
  register(dirIn: string): ProjectEntry {
    const dir = resolve(dirIn.replace(/^~(?=\/|$)/, homedir()));
    const m = this.opts.loadManifest(manifestPath(dir));
    const reg = this.read();
    const existing = reg.projets.find((x) => x.dir === dir);
    if (existing) return existing;
    let slug = slugify(m.project.name);
    for (let i = 2; reg.projets.some((p) => p.slug === slug); i++) slug = `${slugify(m.project.name)}-${i}`;
    const entry: ProjectEntry = { slug, name: m.project.name, description: m.project.description, dir, createdAt: Date.now(), phase: null };
    reg.projets.push(entry);
    this.write(reg);
    return entry;
  }

  async close() {
    await this.closeCurrent();
  }

  lastActive(): string | null {
    return this.read().actif;
  }
}
