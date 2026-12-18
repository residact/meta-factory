// Opérations git de l'usine : un worktree et une branche t/<ID> par ticket, diff, périmètre, intégration sur main.
// L'usine est seule à écrire sur la branche principale pendant qu'elle tourne (hors tickets/, qu'elle commite elle-même).
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Manifest } from "./manifest.ts";
import { covered, run } from "./util.ts";
import { expandVars } from "./manifest.ts";

export interface SnapshotInfo {
  tag: string;
  name: string;
  note: string;
  commit: string;
  shortCommit: string;
  commitSubject: string;
  createdAt: number;
  isCurrent: boolean;
  commitsAhead: number;
  commitsBehind: number;
  auto: boolean;
}

const SNAP_PREFIX = "snap/";
const shQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const slugify = (s: string) =>
  s.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 36);
const stampNow = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

export class Git {
  constructor(private readonly m: Pick<Manifest, "root" | "usine" | "tickets" | "workspace" | "factory">) {}

  private async git(args: string, cwd = this.m.root, timeoutMs = 120_000) {
    // Identité propre à l'usine : ses commits sont reconnaissables et ne dépendent pas de la configuration de la machine.
    const r = await run(`git -c user.name=Usine -c user.email=usine@localhost -c commit.gpgsign=false ${args}`, { cwd, timeoutMs });
    return r;
  }

  private async ok(args: string, cwd = this.m.root) {
    const r = await this.git(args, cwd);
    if (r.code !== 0) throw new Error(`git ${args} : ${r.out.trim().slice(-800)}`);
    return r.out.trim();
  }

  head(cwd = this.m.root) {
    return this.ok("rev-parse HEAD", cwd);
  }

  branch() {
    return this.ok("rev-parse --abbrev-ref HEAD");
  }

  worktreeDir(ticketId: string) {
    return join(this.m.factory.worktrees, ticketId);
  }

  /** Fichiers modifiés de la branche principale, hors tickets/ (que l'usine gère). */
  async dirtyOutsideTickets(): Promise<string[]> {
    const ticketsRel = relative(this.m.root, this.m.tickets.dir);
    const r = await this.git("status --porcelain=v1 --untracked-files=all");
    if (r.code !== 0) throw new Error(`git status : ${r.out.trim()}`);
    // Format « XY chemin » : ne pas rogner la sortie, l'espace de tête fait partie du statut.
    return r.out
      .split("\n")
      .filter((l) => l.length > 3)
      .map((l) => l.slice(3).replace(/^"(.*)"$/, "$1"))
      .filter((f) => !f.startsWith(`${ticketsRel}/`) && !f.startsWith(".usine/"));
  }

  /** Commite tickets/ s'il a changé (les tickets voyagent avec le code). */
  async commitTickets(message: string) {
    if (!this.m.factory.commitTickets) return;
    const rel = this.m.tickets.dir.slice(this.m.root.length + 1);
    await this.git(`add -A -- ${rel}`);
    const staged = await this.git(`diff --cached --quiet -- ${rel}`);
    if (staged.code !== 0) await this.git(`commit -q --no-verify -m ${JSON.stringify(message)} -- ${rel}`);
  }

  async commitDesign(writes: string[], removed: string[]) {
    const paths = [...writes];
    for (const path of removed) {
      if ((await this.git("ls-files --error-unmatch -- " + shQuote(":(literal)" + path))).code === 0) paths.push(path);
    }
    const list = paths.map(p => shQuote(":(literal)" + p)).join(" ");
    await this.ok("add -A -- " + list);
    if ((await this.git("diff --cached --quiet -- " + list)).code !== 0)
      await this.ok("commit -q --no-verify -m 'Conception : corrections et fichiers fournis' -- " + list);
  }

  /** Commite des chemins de la branche principale (documents de conception, assets fournis…). */
  async commitPaths(paths: string[], message: string) {
    const list = paths.filter((p) => existsSync(join(this.m.root, p))).map((p) => JSON.stringify(p)).join(" ");
    if (!list) return;
    await this.git(`add -A -- ${list}`);
    const staged = await this.git(`diff --cached --quiet -- ${list}`);
    if (staged.code !== 0) await this.ok(`commit -q --no-verify -m ${JSON.stringify(message)} -- ${list}`);
  }

  /**
   * Crée (ou retrouve) le worktree du ticket. `fresh` repart de la base : ancien worktree et branche supprimés.
   * Sinon (tentative suivante), garde le travail déjà fait sur la branche.
   */
  async prepareWorktree(ticketId: string, base: string, fresh: boolean): Promise<string> {
    const dir = this.worktreeDir(ticketId);
    const branch = `t/${ticketId}`;
    if (fresh || !existsSync(dir)) {
      await this.git(`worktree remove --force ${JSON.stringify(dir)}`);
      await this.git("worktree prune");
      if (fresh) await this.git(`branch -D ${branch}`);
      const exists = (await this.git(`rev-parse --verify --quiet ${branch}`)).code === 0;
      await this.ok(exists ? `worktree add -q ${JSON.stringify(dir)} ${branch}` : `worktree add -q -b ${branch} ${JSON.stringify(dir)} ${base}`);
      for (const cmd of this.m.workspace.prepare) {
        const r = await run(expandVars(cmd, this.m, dir), { cwd: dir, timeoutMs: 600_000 });
        if (r.code !== 0) throw new Error(`préparation du worktree : ${cmd} → ${r.out.trim().slice(-400)}`);
      }
      await this.excludePrepared();
    }
    return dir;
  }

  /** Indexe tout et liste les fichiers modifiés depuis la base (fichiers liés par la préparation exclus). */
  /** Chemins créés par workspace.prepare ({wt}/x) : jamais du travail. Ajoutés à info/exclude, commun à tous les worktrees. */
  preparedPaths(): string[] {
    const out = new Set<string>();
    for (const cmd of this.m.workspace.prepare) for (const m of cmd.matchAll(/\{wt\}\/([^\s;&|"']+)/g)) out.add(m[1].replace(/\/$/, ""));
    return [...out];
  }

  private async excludePrepared() {
    const common = (await this.ok("rev-parse --git-common-dir")).trim();
    const file = resolve(this.m.root, common, "info", "exclude");
    mkdirSync(dirname(file), { recursive: true });
    const have = existsSync(file) ? readFileSync(file, "utf8") : "";
    const missing = this.preparedPaths().filter((p) => !have.split("\n").includes(`/${p}`));
    if (missing.length) appendFileSync(file, `${have.endsWith("\n") || !have ? "" : "\n"}# usine : workspace.prepare\n${missing.map((p) => `/${p}`).join("\n")}\n`);
  }

  async changedFiles(dir: string, base: string): Promise<string[]> {
    await this.ok("add -A", dir);
    const out = await this.ok(`diff --cached --name-only ${base}`, dir);
    return out.split("\n").filter(Boolean);
  }

  async diff(dir: string, base: string): Promise<string> {
    await this.ok("add -A", dir);
    const r = await this.git(`diff --cached --stat --patch ${base}`, dir);
    return r.out;
  }

  /** Diff d'une branche déjà commitée (pour l'interface, même après suppression du worktree). */
  async branchDiff(branch: string, base: string): Promise<string> {
    const r = await this.git(`diff --stat --patch ${base} ${branch}`);
    if (r.code === 0) return r.out;
    // Branche supprimée après fusion : on retrouve le commit de fusion « T-0012 : … ».
    const id = branch.replace(/^t\//, "");
    const h = (await this.git(`log --merges -1 --format=%H --grep=${JSON.stringify(`^${id} :`)}`)).out.trim();
    if (h) {
      const m = await this.git(`diff --stat --patch ${h}^1 ${h}`);
      if (m.code === 0) return m.out;
    }
    return `(diff indisponible : ${r.out.trim()})`;
  }

  async commitWork(dir: string, message: string) {
    await this.ok("add -A", dir);
    const staged = await this.git("diff --cached --quiet", dir);
    if (staged.code !== 0) await this.ok(`commit -q --no-verify -m ${JSON.stringify(message)}`, dir);
  }

  /** Fichiers hors périmètre : non autorisés par le ticket, ou réservés (sauf dérogation explicite). */
  outOfScope(changed: string[], allowed: string[], ticketType: string): string[] {
    const override = this.m.workspace.reservedOverrideTypes.includes(ticketType);
    return changed.filter((f) => {
      if (!covered(f, allowed)) return true;
      if (ticketType === "architecture") return false; // l'architecture pose les fondations, réservés compris
      if (!covered(f, this.m.workspace.reserved)) return false;
      // Un fichier réservé n'est permis qu'à un type autorisé ET s'il est cité explicitement (pas via un dossier).
      return !(override && allowed.includes(f));
    });
  }

  /**
   * Intègre la branche du ticket : on fusionne d'abord main DANS la branche (dans le worktree) pour vérifier le
   * résultat exact, puis main avance par une fusion sans fast-forward qui ne peut plus entrer en conflit.
   */
  async mergeMainInto(dir: string): Promise<{ ok: boolean; conflict: string }> {
    const main = await this.branch();
    const r = await this.git(`merge --no-edit -q ${main}`, dir);
    if (r.code === 0) return { ok: true, conflict: "" };
    const files = (await this.git("diff --name-only --diff-filter=U", dir)).out.trim();
    await this.git("merge --abort", dir);
    return { ok: false, conflict: files || r.out.trim().slice(-600) };
  }

  async integrate(ticketId: string, title: string) {
    await this.ok(`merge --no-ff -q -m ${JSON.stringify(`${ticketId} : ${title}`)} t/${ticketId}`);
  }

  async removeWorktree(ticketId: string, deleteBranch: boolean) {
    await this.git(`worktree remove --force ${JSON.stringify(this.worktreeDir(ticketId))}`);
    await this.git("worktree prune");
    if (deleteBranch) await this.git(`branch -D t/${ticketId}`);
  }

  /** Supprime tous les worktrees de tickets (et leurs branches t/*) avant un rollback. */
  async clearTicketWorktrees() {
    const wtRoot = resolve(this.m.factory.worktrees) + "/";
    const list = (await this.git("worktree list --porcelain")).out;
    for (const line of list.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const dir = resolve(line.slice(9).trim());
      if (dir.startsWith(wtRoot)) await this.git(`worktree remove --force ${JSON.stringify(dir)}`);
    }
    await this.git("worktree prune");
    const branches = (await this.git("for-each-ref --format=%(refname:short) refs/heads/t/")).out
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const b of branches) await this.git(`branch -D ${JSON.stringify(b)}`);
  }

  private assertSnapTag(tag: string) {
    if (!tag.startsWith(SNAP_PREFIX) || !/^snap\/[a-zA-Z0-9._/-]+$/.test(tag))
      throw new Error(`Tag de snapshot invalide : ${tag}`);
  }

  /** Liste les snapshots (tags annotés snap/*) du plus récent au plus ancien. */
  async listSnapshots(): Promise<SnapshotInfo[]> {
    const head = (await this.git("rev-parse HEAD")).out.trim();
    const raw = (
      await this.git(
        `for-each-ref --sort=-creatordate --format="%(refname:short)%00%(*objectname)%00%(objectname)%00%(creatordate:unix)%00%(contents)%01" refs/tags/${SNAP_PREFIX}`,
      )
    ).out;
    if (!raw.trim()) return [];
    const items: SnapshotInfo[] = [];
    for (const rec of raw.split("\x01")) {
      const cleaned = rec.replace(/^\n+/, "");
      if (!cleaned) continue;
      const parts = cleaned.split("\x00");
      if (parts.length < 5) continue;
      const [tag, deref, obj, unixStr, ...rest] = parts;
      const commit = (deref || obj).trim();
      if (!tag || !commit) continue;
      const content = rest.join("\x00").trim();
      const lines = content.split("\n");
      const name = (lines[0] || tag.slice(SNAP_PREFIX.length)).trim();
      const note = lines.slice(1).join("\n").trim();
      const commitSubject = (await this.git(`log -1 --format=%s ${commit}`)).out.trim();
      let commitsBehind = 0;
      let commitsAhead = 0;
      if (head && commit !== head) {
        const lr = (await this.git(`rev-list --left-right --count ${commit}...${head}`)).out.trim().split(/\s+/);
        commitsBehind = Number(lr[0]) || 0;
        commitsAhead = Number(lr[1]) || 0;
      }
      items.push({
        tag,
        name,
        note,
        commit,
        shortCommit: commit.slice(0, 7),
        commitSubject,
        createdAt: (Number(unixStr) || 0) * 1000,
        isCurrent: !!head && commit === head,
        commitsAhead,
        commitsBehind,
        auto: tag.startsWith(`${SNAP_PREFIX}auto-`),
      });
    }
    return items;
  }

  /** Crée un tag git annoté snap/* sur le HEAD courant. */
  async createSnapshot(name: string, note = "", auto = false): Promise<SnapshotInfo> {
    const label = name.trim() || `Snapshot ${stampNow()}`;
    const sl = slugify(label);
    const base = `${SNAP_PREFIX}${auto ? "auto-" : ""}${stampNow()}${sl ? `-${sl}` : ""}`;
    let tag = base;
    for (let i = 2; (await this.git(`rev-parse --verify --quiet refs/tags/${tag}`)).code === 0; i++) tag = `${base}-${i}`;
    const msg = note.trim() ? `${label}\n\n${note.trim()}` : label;
    await this.ok(`tag -a ${shQuote(tag)} -m ${shQuote(msg)}`);
    const all = await this.listSnapshots();
    const found = all.find((s) => s.tag === tag);
    if (!found) throw new Error(`Snapshot créé mais introuvable : ${tag}`);
    return found;
  }

  /** Réinitialise la branche principale (code + tickets + docs) sur un tag snap/*. */
  async rollbackToSnapshot(tag: string) {
    this.assertSnapTag(tag);
    if ((await this.git(`rev-parse --verify --quiet refs/tags/${tag}`)).code !== 0)
      throw new Error(`Snapshot introuvable : ${tag}`);
    await this.ok(`reset --hard ${JSON.stringify(tag)}`);
    // Nettoie les fichiers non suivis (ex. nouveaux tickets créés après le snapshot) sans toucher aux dossiers locaux de l'usine.
    await this.ok("clean -fd -e .usine -e .bin -e .cache -e .tooling");
  }

  /** Empreinte SHA-1 de l'arbre de travail (HEAD + diff suivi + fichiers non suivis hors .cache/ et .usine/). */
  async worktreeFingerprint(dir: string): Promise<string> {
    const h = createHash("sha1");
    const head = (await this.git("rev-parse HEAD", dir)).out.trim();
    h.update(head).update("\0");
    const st = await this.git("status --porcelain=v1 --untracked-files=all", dir);
    const lines = st.out
      .split("\n")
      .filter((l) => l.length > 3)
      .map((l) => ({ xy: l.slice(0, 2), path: l.slice(3).replace(/^"(.*)"$/, "$1") }))
      .filter((e) => !e.path.startsWith(".cache/") && !e.path.startsWith(".usine/") && e.path !== ".cache" && e.path !== ".usine")
      .sort((a, b) => a.path.localeCompare(b.path));
    for (const e of lines) {
      h.update(e.xy).update(":").update(e.path).update("\0");
      if (e.xy === "??") {
        const abs = join(dir, e.path);
        try {
          const s = statSync(abs);
          if (s.isFile()) {
            h.update(String(s.size)).update(":");
            if (s.size <= 1_048_576) h.update(readFileSync(abs));
            else h.update(String(s.mtimeMs));
          }
        } catch { /* supprimé entre temps */ }
      }
    }
    const diff = await this.git("diff HEAD", dir);
    h.update(diff.out);
    return h.digest("hex");
  }

  /** Supprime un tag snap/* (ne touche pas aux commits). */
  async deleteSnapshot(tag: string) {
    this.assertSnapTag(tag);
    if ((await this.git(`rev-parse --verify --quiet refs/tags/${tag}`)).code !== 0)
      throw new Error(`Snapshot introuvable : ${tag}`);
    await this.ok(`tag -d ${JSON.stringify(tag)}`);
  }
}
