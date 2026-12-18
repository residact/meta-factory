import { applyDesign, designView, planDesign, detachAssets, DesignConflict, type DesignChange } from "./design.ts";
import { Research } from "./research.ts";
import { createAgentKit } from "./agent-kit.ts";
import { readinessProblems, type ToolHost } from "./tools.ts";
import type { ConceptionHost } from "./conception.ts";
// Le cœur de la factory. Le CODE décide (quel ticket, quel ordre, quels contrôles, fusion ou correction) ; les agents Qwen
// font le travail ouvert (écrire le code, relire, planifier). Chaque run avance par phases enregistrées dans la base
// durable : un redémarrage reprend chaque run à sa phase, et retrouve ses conversations par requestId.
import { FactoryNode, Mutex, Network, PhaseRunner, scheduleTickets } from "meta-factory";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness, type Conversation, type ConversationId, type UserInput } from "@earendil-works/pi-durable";
import { openFactory } from "meta-factory/durable";
import {
answersMessage, type AssetRequest, assetsMessage, conceptionProblems, initialProject,
insertMilestoneInList, type Phase, ProjectDoc, type ProjectState, sectionStatus, writeMilestonesFiles
} from "./conception.ts";
import { Git, type SnapshotInfo } from "./git.ts";
import { applyLocalModels, createLocalModels, modelSupportsVideo, type ModelStatus, PROVIDER, probeProviders, providerViews, providerId, readProviders, validateProviderModel } from "./llm.ts";
import { buildVideoToolParts, findFfmpeg, isVideoPath, transcodeVideoToMp4 } from "./video.ts";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import YAML from "yaml";
import { type Manifest, type MilestoneDef, type ReviewerDef, type Role, roleMaxTokens, type Thinking } from "./config.ts";
import {
type AgentInfo, Agents, FactorySettings, type InferenceStat, type Metrics, MetricsDoc, type MilestoneGate, Milestones, type ReviewResult, type Run, type RunPhase, Runs,
type Settings, Timeline, type TimelineEvent,
} from "./state.ts";
import { FACTORY_STATUSES, isExternalAssignee, normalizeExternalAssignee, type Ticket, type TicketAssignee, type TicketStore } from "./tickets.ts";
import { type AutoCheckReport, buildPrefillData, pendingHumanChecks, renderSheet, replaceSheet, type Scenario, sheetItems, sheetProblems, uncovered } from "./fiche.ts";
import { fill, minutes, run, type RunResult, Semaphore, sleep, tail } from "./util.ts";
import { readView, sumUsage } from "./views.ts";

const NOT_WORK = ["epic", "test_humain"];
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export interface InsertMilestoneInput {
  id: string;
  title: string;
  objectif?: string;
  sortie?: string[];
  afterId?: string | null;
  notify?: boolean;
}

const MAX_ENGINE_RETRIES = 6;

import type { AgentKit, AgentSpec, WorkerReport, Verdict } from "./agents.ts";
import { renderBody } from "./tickets.ts";

export abstract class ProductionFactory<M extends Manifest = Manifest, Usage extends object = object> extends FactoryNode {
  protected buildAgents(): Promise<AgentKit> {
    return createAgentKit(this.m, this.toolHost(), this.conceptionHost());
  }
  protected toolHost(): ToolHost {
    return {
      m: this.m,
      tickets: this.tickets,
      ticketHistory: id => this.runsOf(id).slice(0, 5).map(r =>
        "\nTentative " + r.attempt + " — " + JSON.stringify({
          status: r.status, error: r.error, feedback: r.feedback,
          controles: r.gates.filter(g => !g.ok).map(g => ({ name: g.name, extrait: g.excerpt.slice(-800) })),
          revues: r.reviews.map(v => ({ verdict: v.verdict, resume: v.summary })),
        }).slice(0, 3000)).join(""),
      research: async (cid, query) => {
        const role = cid === this.pilotId ? "pilote" : cid === this.settings.doctorConversationId ? "doctor" : null;
        if (!role) throw new Error("Recherche interdite pour ce rôle");
        const result = await this.research.request(cid, role, query);
        this.emitChanged();
        this.event(null, role, "warn", "Recherche web à valider dans l’onglet " + role);
        return result;
      },
      agentOf: (cid) => this.agents.get(cid),
      runOf: (cid) => this.runOfConversation(cid),
      recordReport: async (cid, report) => this.recordReport(cid, report),
      recordVerdict: async (cid, verdict) => this.recordVerdict(cid, verdict),
      event: (t, k, l, msg) => this.event(t, k, l, msg),
      currentMilestone: () => this.currentMilestone() ?? this.m.tickets.milestones.find((x) => this.milestones.get(x.id)?.status !== "valide")?.id ?? null,
      pilotBoard: (cid) => (cid === this.settings.pilotConversationId ? this.pilotBoard() : undefined),
      recordInference: (cid, ms, usage, error) => this.recordInference(cid, ms, usage, error),
      runCachedCheck: (cwd, cmd, timeoutMs, logFile) => this.runCachedCheck(cwd, cmd, timeoutMs, logFile),
      hasWorktreeChanges: (cid, cwd) => this.hasWorktreeChanges(cid, cwd),
      writeMilestoneSheet: (jalon, scenarios) => this.writeMilestoneSheet(jalon, scenarios),
      maxTokensFor: (cid) => {
        const r = this.roleOf(cid);
        return r ? roleMaxTokens(this.m, r) : undefined;
      },
      conversationSupportsVideo: (cid) => this.conversationSupportsVideo(cid),
    };
  }
  protected conceptionHost(): ConceptionHost {
    return {
      m: this.m,
      state: () => this.project,
      withDesignLock: fn => this.mainLock.lock(fn),
      save: (mut) => this.saveProject(mut),
      event: (k, l, msg) => this.event(null, k, l, msg),
    };
  }
  protected abstract createArchitecture(note: string | null): Ticket;
  protected abstract runMilestoneAutoChecks(ms: MilestoneDef): Promise<AutoCheckReport>;
  protected abstract runSmokeGate(cwd: string, ticketId: string, logPath?: string): Promise<{ok:boolean; out:string; metrics?: object}>;
  protected readiness(t: Pick<Ticket,"type" | "files" | "body" | "depends">) {
    return readinessProblems(this.m, t, this.tickets);
  }
  protected recordPerfSample(_id: string, _metrics: object) {}
  protected performanceReview(_t: Ticket, _diff: string) { return false; }
  protected async restoreChildren() {}
  protected async recoverChildren() {}
  protected closeChildren() {}
  protected childActivity() { return 0; }
  protected async dispatchChildren(_free: number) {}
  protected childModels(_roles: Record<string, { provider?: string; model: string; maxTokens?: number }>) {}
  protected async childUsage(_usage: (cid: number | null) => Promise<{input:number;output:number}>): Promise<Usage> { return {} as Usage; }
  protected async configureChildren() {}
  protected async childReport(_cid: number, _report: WorkerReport) {}
  protected async childVerdict(_cid: number, _v: Verdict) {}
  protected roleFallbacks(): [string,string][] { return [["concepteur","pilote"], ["doctor","pilote"]]; }
  protected conversationSupportsVideo(cid: number) {
    const role = this.roleOf(cid);
    const rm = role && this.m.models.roles[role];
    return !!rm && modelSupportsVideo(rm.model, rm.provider);
  }
  protected get videoTool() { return "video"; }
  protected get testTool() { return "test"; }
  research!: Research;
  harness!: Harness;
  kit!: AgentKit;
  readonly git: Git;
  protected runs = new Map<string, Run>();
  protected agents = new Map<number, AgentInfo>();
  protected localModels!: MutableModels;
  protected metrics: Metrics = { since: Date.now(), byRole: {}, byDay: {} };
  protected metricsTimer?: NodeJS.Timeout;
  protected reports = new Map<number, WorkerReport>();
  protected timeline: TimelineEvent[] = [];
  protected settings!: Settings;
  private doctorOpening?: Promise<number>;
  protected milestones = new Map<string, MilestoneGate>();
  protected sheetAsked = new Set<string>();
  protected milestoneReadyLogged = new Set<string>();
  protected generatingMilestoneSheet = new Set<string>();
  protected driving = new PhaseRunner();
  protected mainLock = new Mutex();
  protected llmSem: Semaphore;
  protected checkCache = new Map<string, { fp: string; res: RunResult }>();
  protected mergesSinceSnapshot = 0;
  protected timer?: NodeJS.Timeout;
  model: ModelStatus;
  protected providers: Record<string, ModelStatus> = {};
  protected closing = false;
  protected needsKickoff = false;
  protected project!: ProjectState;
  protected conceptionStarted = false;

  constructor(readonly m: M, readonly tickets: TicketStore,
    options: { network?: Network; address?: string } = {}) {
    const network = options.network ?? new Network();
    super(options.address ?? m.root, network);
    this.setMaxListeners(100);
    this.git = new Git(m);
    this.llmSem = new Semaphore(m.factory.maxLlmConcurrency);
    this.model = { url: m.models.endpoint, ok: false, models: [], error: "pas encore vérifié" };
  }

  // ================================================================ ouverture et reprise

  async open() {
    mkdirSync(this.m.factory.data, { recursive: true });
    this.cleanPieces();
    this.kit = await this.buildAgents();
    this.localModels = createLocalModels(this.m);
    this.harness = await openFactory(this.m.root, this.m.factory.data, this.localModels, this.kit.registry);
    this.research = new Research(this.harness, async (cid, requestId, content) => {
      const c = await this.conversation(cid);
      await c.submit({ type: "input", content, requestId, whenBusy: "followUp" }, ctx);
    });
    this.settings = clone((await this.harness.snapshot(FactorySettings, ctx)) ?? { paused: false, parallel: null, pilotConversationId: null, controlConversationId: null });
    for (const r of Object.values((await this.harness.snapshot(Runs, ctx))?.items ?? {})) this.runs.set(r.id, clone(r));
    for (const a of Object.values((await this.harness.snapshot(Agents, ctx))?.items ?? {})) this.agents.set(a.conversationId, clone(a));
    for (const g of Object.values((await this.harness.snapshot(Milestones, ctx))?.items ?? {})) this.milestones.set(g.id, clone(g));
    this.timeline = clone((await this.harness.snapshot(Timeline, ctx))?.items ?? []);
    this.project = { ...initialProject(), ...clone((await this.harness.snapshot(ProjectDoc, ctx)) ?? {}) };
    this.metrics = clone((await this.harness.snapshot(MetricsDoc, ctx)) ?? { since: Date.now(), byRole: {}, byDay: {} });
    await this.research.pending();
    await this.restoreChildren();
    await this.ensurePilot();
    if (this.phase === "conception" || this.phase === "validation_conception") await this.ensureConcepteur();
    if (this.phase === "production") this.needsKickoff = true; // requestId fixe : sans effet si déjà fait
    this.harness.resume();
    await this.refreshProviders();

    // Un run dont la copie de travail n'est pas sous le dossier de worktrees de CE projet vient d'une autre installation
    // (base copiée, projet déplacé) : le reprendre agirait sur les fichiers d'une autre usine. Il est arrêté, jamais repris.
    const wtRoot = resolve(this.m.factory.worktrees) + "/";
    for (const r of this.runs.values()) {
      if (r.status !== "running" || !r.worktree || resolve(r.worktree).startsWith(wtRoot)) continue;
      r.status = "aborted";
      r.phase = "echec";
      r.endedAt = Date.now();
      await this.saveRun(r);
      this.event(r.ticketId, "run", "warn", `${r.id} non repris : sa copie de travail (${r.worktree}) n'appartient pas à ce projet`);
    }

    // Tickets restés « dans la factory » sans run actif (arrêt brutal pendant une transition) : retour à « prêt »
    // sauf s'ils sont pris en charge par une IA externe.
    for (const t of this.tickets.list())
      if (FACTORY_STATUSES.includes(t.status) && !this.activeRunOf(t.id) && !isExternalAssignee(t.assignee))
        this.tickets.update(t.id, { status: "pret" }, "usine", "reprise après arrêt");
    await this.recoverChildren();

    // En pause au démarrage : pi-durable reprendrait de lui-même les générations interrompues ; on les suspend.
    if (this.settings.paused) await this.suspendRuns(this.allRuns().filter((r) => r.status === "running" && !r.paused));
    for (const r of this.runs.values()) if (r.status === "running") void this.drive(r.id);

    this.tickets.on("created", (t: Ticket, _before: unknown, by?: string) => this.onTicketCreated(t, by));
    this.tickets.on("changed", () => this.emitChanged());
    this.tickets.watch();
    this.event(null, "usine", "info", `factory ouverte : ${this.tickets.list().length} tickets`);
    this.timer = setInterval(() => void this.tick(), 3000);
    void this.tick();
  }

  async close() {
    this.closing = true;
    this.closeChildren();
    this.disconnect();
    clearInterval(this.timer);
    this.tickets.close();
    await this.kit.close();
    await this.harness.close(ctx);
  }

  // ================================================================ état, événements

  get paused() {
    return this.settings.paused;
  }
  get parallel() {
    return this.settings.parallel ?? this.m.factory.parallel;
  }
  get pilotId() {
    return this.settings.pilotConversationId!;
  }

  protected async saveSettings() {
    await this.harness.commit(async (tx) => Object.assign(await tx.doc(FactorySettings), clone(this.settings)), ctx);
    this.emitChanged();
  }

  /** Suspend des runs : leurs agents s'arrêtent (conversation gardée), la reprise continuera à la même phase. */
  protected async suspendRuns(runs: Run[]) {
    for (const r of runs) {
      r.paused = true;
      if (r.phase === "travail" && r.worker.conversationId) r.resumes = (r.resumes ?? 0) + 1;
      await this.saveRun(r);
      const cids = r.phase === "travail" ? [r.worker.conversationId] : r.phase === "relecture" ? r.reviews.filter((x) => x.status === "running").map((x) => x.conversationId) : [];
      for (const cid of cids) if (cid) await (await this.conversation(cid)).abort(ctx).catch(() => {});
      if (r.phase === "relecture") {
        r.reviews = r.reviews.filter((x) => x.status !== "running"); // refaites à neuf à la reprise
        await this.saveRun(r);
      }
    }
  }

  /**
   * Pause : plus aucun ticket ne démarre, et les runs en cours s'arrêtent SANS rien perdre. Le tour de l'ouvrier est
   * interrompu (sa conversation et ses fichiers restent) et reprendra par « reprends où tu en étais » ; une relecture en
   * cours est refaite à la reprise ; contrôles et intégration finissent leur étape. Chaque run garde sa phase, même après
   * un redémarrage. Reprise : les runs repartent de leur phase.
   */
  async setPaused(paused: boolean) {
    if (this.settings.paused === paused) return;
    this.settings.paused = paused;
    await this.saveSettings();
    const running = this.allRuns().filter((r) => r.status === "running");
    if (paused) {
      await this.suspendRuns(running);
      this.event(null, "usine", "warn", `factory en pause : ${running.length} run(s) suspendu(s), ils reprendront à leur étape`);
    } else {
      for (const r of running) {
        r.paused = false;
        await this.saveRun(r);
        void this.drive(r.id);
      }
      this.event(null, "usine", "ok", `factory relancée${running.length ? ` : ${running.length} run(s) reprennent` : ""}`);
    }
  }

  async setParallel(n: number) {
    this.settings.parallel = Math.max(1, Math.min(8, Math.round(n)));
    await this.saveSettings();
  }

  // ================================================================ personnel : modèles, réflexion, limites

  providerAccounts() {
    return { models: this.localModels, refresh: () => this.refreshProviders() };
  }

  protected async refreshProviders() {
    const configs = this.m.models.providers;
    const statuses = await probeProviders(this.m, this.localModels);
    if (configs !== this.m.models.providers) return;
    this.providers = statuses;
    this.model = statuses[this.m.models.roles.pilote.provider ?? PROVIDER]!;
  }

  protected online(role: Role) {
    return this.providers[this.m.models.roles[role].provider ?? PROVIDER]?.ok ?? this.model.ok;
  }

  protected registerStaffModels() {
    if (!this.localModels) return;
    const roles = { ...this.m.models.roles } as Record<string, { provider?: string; model: string; maxTokens?: number }>;
    this.childModels(roles);
    applyLocalModels(this.localModels, { models: { ...this.m.models, roles } });
  }

  /** Le personnel de la factory : qui travaille avec quel modèle, ses limites, et ce qu'il a consommé. */
  async staffView() {
    const m = this.m;
    const runs = this.allRuns();
    const workers = runs.reduce((a, r) => ({ input: a.input + r.tokens.input, output: a.output + r.tokens.output }), { input: 0, output: 0 });
    const roleUsage = async (cid: number | null) => (cid ? await this.usage(cid).catch(() => ({ input: 0, output: 0 })) : { input: 0, output: 0 });
    const count = (role: string) => [...this.agents.values()].filter((a) => a.role === role).length;
    const comp = this.kit.pilotCompaction();
    return {
      providers: providerViews(m, this.providers),
      endpoint: this.model.url,
      available: this.model.models,
      modelOk: this.model.ok,
      vision: m.models.vision,
      contextWindow: m.models.contextWindow,
      maxTokens: m.models.maxTokens,
      pilotCompactAt: m.models.contextWindow - (comp.reserveTokens ?? 0),
      keepRecentTokens: comp.keepRecentTokens ?? 0,
      parallel: this.parallel,
      maxLlmConcurrency: m.factory.maxLlmConcurrency,
      maxAttempts: m.factory.maxAttempts,
      workerTimeoutMin: m.factory.workerTimeoutMin,
      reviewerTimeoutMin: m.factory.reviewerTimeoutMin,
      roles: Object.keys(m.models.roles).map((role) => ({
        role,
        provider: m.models.roles[role].provider ?? PROVIDER,
        model: m.models.roles[role].model,
        thinking: m.models.roles[role].thinking,
        maxTokens: roleMaxTokens(m, role),
        maxTokensOwn: m.models.roles[role].maxTokens ?? null,
        conversations: count(role),
      })),
      specialites: Object.entries(m.agents.specialites).map(([type, sp]) => ({ type, thinking: sp.thinking ?? null })),
      reviewers: m.agents.relecteurs.map((r) => ({ id: r.id, label: r.label })),
      usage: {
        doctor: await roleUsage(this.settings.doctorConversationId ?? null),
        pilote: await roleUsage(this.settings.pilotConversationId ?? null),
        concepteur: await roleUsage(this.project.conceptionConversationId),
        ...await this.childUsage(roleUsage),
        ouvriers: workers,
        runs: runs.length,
      },
    };
  }

  /**
   * Change le personnel : écrit usine.yaml (commentaires gardés), redéclare les modèles et reconfigure les agents
   * durables (pilote, concepteur). Les ouvriers et relecteurs prennent le réglage à leur prochaine conversation.
   */
  async updateStaff(p: {
    providers?: Record<string, { endpoint: string; type?: "local" | "api" }>;
    roles?: Partial<Record<Role, { provider?: string; model?: string; thinking?: Thinking; maxTokens?: number | null }>>;
    contextWindow?: number; maxTokens?: number; pilotCompactAt?: number;
    parallel?: number; maxLlmConcurrency?: number; maxAttempts?: number; workerTimeoutMin?: number; reviewerTimeoutMin?: number;
  }) {
    const m = this.m;
    const THINK: Thinking[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
    const int = (v: unknown, min: number, max: number, name: string) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} : entier entre ${min} et ${max} attendu`);
      return n;
    };
    // Tout est vérifié avant d'appliquer quoi que ce soit : une valeur refusée ne laisse rien à moitié changé.
    const additions = readProviders(p.providers, true);
    for (const id of Object.keys(additions)) {
      if (Object.hasOwn(m.models.providers ?? {}, id)) throw new Error("Provider déjà déclaré");
    }
    const providers = { ...m.models.providers, ...additions };
    const roles = Object.entries(p.roles ?? {}) as [Role, { provider?: string; model?: string; thinking?: Thinking; maxTokens?: number | null }][];
    for (const [role, r] of roles) {
      if (!Object.hasOwn(m.models.roles, role)) throw new Error(`Rôle inconnu : ${role}`);
      providerId(r.provider, providers);
      if (r.model !== undefined && (typeof r.model !== "string" || !r.model.trim())) throw new Error(`${role} : modèle vide`);
      const provider = r.provider ?? m.models.roles[role].provider ?? PROVIDER;
      validateProviderModel(provider, r.model?.trim() ?? m.models.roles[role].model, providers);
      if (r.thinking !== undefined && !THINK.includes(r.thinking)) throw new Error(`${role} : réflexion inconnue (${THINK.join(", ")})`);
    }
    const win = p.contextWindow !== undefined ? int(p.contextWindow, 8192, 4_194_304, "fenêtre de contexte") : m.models.contextWindow;
    const out = p.maxTokens !== undefined ? int(p.maxTokens, 1024, 524_288, "jetons de réponse") : m.models.maxTokens;
    if (out * 2 > win) throw new Error("Les jetons de réponse doivent tenir au moins deux fois dans la fenêtre de contexte.");
    // Plafond par rôle : un nombre le fixe, null le rend au réglage global.
    const roleMax = new Map<Role, number | null>();
    for (const [role, r] of roles) {
      if (r.maxTokens === undefined) continue;
      roleMax.set(role, r.maxTokens === null ? null : int(r.maxTokens, 1024, 524_288, `jetons de réponse (${role})`));
    }
    for (const role of Object.keys(m.models.roles) as Role[]) {
      const own = roleMax.has(role) ? roleMax.get(role) : m.models.roles[role].maxTokens;
      if (own != null && own * 2 > win) throw new Error(`${role} : les jetons de réponse doivent tenir au moins deux fois dans la fenêtre de contexte.`);
    }
    const compactAt = p.pilotCompactAt !== undefined ? int(p.pilotCompactAt, 16_384, 4_194_304, "seuil de résumé du pilote") : undefined;
    const attempts = p.maxAttempts !== undefined ? int(p.maxAttempts, 1, 10, "tentatives") : undefined;
    const wTimeout = p.workerTimeoutMin !== undefined ? int(p.workerTimeoutMin, 5, 480, "délai ouvrier") : undefined;
    const rTimeout = p.reviewerTimeoutMin !== undefined ? int(p.reviewerTimeoutMin, 2, 240, "délai relecteur") : undefined;
    const parallel = p.parallel !== undefined ? int(p.parallel, 1, 8, "ouvriers en parallèle") : undefined;
    const llmConc = p.maxLlmConcurrency !== undefined ? int(p.maxLlmConcurrency, 1, 16, "concurrence LLM") : undefined;

    const doc = YAML.parseDocument(readFileSync(m.file, "utf8"));
    for (const [id, config] of Object.entries(additions)) doc.setIn(["models", "providers", id], { endpoint: config.endpoint, type: config.type });
    if (Object.keys(additions).length) m.models.providers = providers;
    // Un changement de serveur ne doit pas déplacer un autre rôle hérité au prochain chargement.
    for (const [child, parent] of this.roleFallbacks()) {
      if (m.models.roles[child] && !doc.hasIn(["models", "roles", child]) && p.roles?.[parent]?.provider !== undefined && !p.roles?.[child])
        roles.push([child, {}]);
    }
    for (const [role, r] of roles) {
      // Un rôle absent du fichier (concepteur qui reprend le pilote) doit garder un modèle une fois écrit.
      if (!doc.hasIn(["models", "roles", role])) {
        const base = m.models.roles[role];
        doc.setIn(["models", "roles", role], doc.createNode({ model: base.model, provider: base.provider ?? PROVIDER,
          thinking: base.thinking, ...(base.maxTokens ? { max_tokens: base.maxTokens } : {}) }));
      }
      if (r.provider !== undefined) doc.setIn(["models", "roles", role, "provider"], (m.models.roles[role].provider = r.provider));
      if (r.model !== undefined) doc.setIn(["models", "roles", role, "model"], (m.models.roles[role].model = r.model.trim()));
      if (r.thinking !== undefined) doc.setIn(["models", "roles", role, "thinking"], (m.models.roles[role].thinking = r.thinking));
      if (roleMax.has(role)) {
        const v = roleMax.get(role)!;
        if (v === null) {
          doc.deleteIn(["models", "roles", role, "max_tokens"]);
          delete m.models.roles[role].maxTokens;
        } else doc.setIn(["models", "roles", role, "max_tokens"], (m.models.roles[role].maxTokens = v));
      }
    }
    if (p.contextWindow !== undefined) doc.setIn(["models", "context_window"], (m.models.contextWindow = win));
    if (p.maxTokens !== undefined) doc.setIn(["models", "max_tokens"], (m.models.maxTokens = out));
    if (compactAt !== undefined) doc.setIn(["models", "pilot_compact_at"], (m.models.pilotCompactAt = compactAt));
    if (attempts !== undefined) doc.setIn(["factory", "max_attempts"], (m.factory.maxAttempts = attempts));
    if (wTimeout !== undefined) doc.setIn(["factory", "worker_timeout_min"], (m.factory.workerTimeoutMin = wTimeout));
    if (rTimeout !== undefined) doc.setIn(["factory", "reviewer_timeout_min"], (m.factory.reviewerTimeoutMin = rTimeout));
    if (llmConc !== undefined) {
      doc.setIn(["factory", "max_llm_concurrency"], (m.factory.maxLlmConcurrency = llmConc));
      this.llmSem.setLimit(llmConc);
    }
    writeFileSync(m.file, doc.toString({ lineWidth: 140 }));
    if (parallel !== undefined) await this.setParallel(parallel);
    this.registerStaffModels();
    if (Object.keys(additions).length || roles.some(([, r]) => r.provider !== undefined)) await this.refreshProviders();
    const reconf = async (cid: number | null | undefined, role: Role) => {
      if (!cid) return;
      const c = await this.harness.conversation(cid as ConversationId, ctx);
      if (!c) return;
      const rm = m.models.roles[role];
      await c.configure({
        model: { provider: rm.provider ?? PROVIDER, modelId: rm.model },
        thinkingLevel: rm.thinking,
        ...(role === "pilote" ? { compaction: this.kit.pilotCompaction() } : {}),
      }, ctx);
    };
    await reconf(this.settings.pilotConversationId, "pilote");
    await reconf(this.settings.doctorConversationId, "doctor");
    await reconf(this.project.conceptionConversationId, "concepteur");
    await this.configureChildren();
    await this.mainLock.lock(() => this.git.commitPaths([basename(this.m.file)], "usine : personnel mis à jour"));
    this.event(null, "usine", "ok", "personnel mis à jour");
    return this.staffView();
  }

  // ================================================================ mesures

  /** Rôle de modèle d'une conversation. */
  protected roleOf(cid: number): Role | undefined {
    if (cid === this.settings.pilotConversationId) return "pilote";
    if (cid === this.project.conceptionConversationId) return "concepteur";
    return this.agents.get(cid)?.role as Role | undefined;
  }

  protected recordInference(cid: number, ms: number, usage: { input?: number; output?: number; cacheRead?: number } | undefined, error: boolean) {
    const role = this.agents.get(cid)?.role ?? (cid === this.settings.pilotConversationId ? "pilote" : "autre");
    const day = new Date().toISOString().slice(0, 10);
    const add = (o: Record<string, InferenceStat>, k: string) => {
      const x = (o[k] ??= { requests: 0, ms: 0, input: 0, output: 0, cacheRead: 0, errors: 0 });
      x.requests++;
      x.ms += ms;
      x.input += usage?.input ?? 0;
      x.output += usage?.output ?? 0;
      x.cacheRead += usage?.cacheRead ?? 0;
      if (error) x.errors++;
    };
    add(this.metrics.byRole, role);
    add(this.metrics.byDay, day);
    // Écrit au plus toutes les 5 s (une génération rapide en rafale ne doit pas multiplier les commits).
    this.metricsTimer ??= setTimeout(() => {
      this.metricsTimer = undefined;
      void this.harness.commit(async (tx) => Object.assign(await tx.doc(MetricsDoc), clone(this.metrics)), ctx).catch(() => {});
    }, 5000);
  }

  /** Toutes les mesures de la factory : inférence (temps, jetons, débit), runs (phases, types, réussite), débit par jour. */
  metricsView() {
    const sum = (xs: InferenceStat[]) => xs.reduce((a, x) => ({
      requests: a.requests + x.requests, ms: a.ms + x.ms, input: a.input + x.input, output: a.output + x.output, cacheRead: a.cacheRead + x.cacheRead, errors: a.errors + x.errors,
    }), { requests: 0, ms: 0, input: 0, output: 0, cacheRead: 0, errors: 0 });
    const withRates = (x: InferenceStat) => ({
      ...x,
      avgMs: x.requests ? Math.round(x.ms / x.requests) : null,
      outputPerSec: x.ms ? +(x.output / (x.ms / 1000)).toFixed(1) : null,
      cacheRate: x.input ? +(x.cacheRead / x.input).toFixed(3) : null,
    });
    const med = (xs: number[]) => {
      if (!xs.length) return null;
      const s = [...xs].sort((a, b) => a - b);
      const i = Math.floor(s.length / 2);
      return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
    };
    const runs = this.allRuns();
    const finished = runs.filter((r) => r.status === "ok" || r.status === "ko");
    const PHASES = ["preparation", "travail", "controles", "relecture", "integration"] as const;
    const phaseMs: Record<string, number[]> = {};
    for (const r of finished) {
      const t = r.phaseTimes as Record<string, number | undefined>;
      const seq = [...PHASES.map((p) => [p, t[p]] as const), ["fin", r.endedAt ?? undefined] as const].filter(([, v]) => typeof v === "number") as [string, number][];
      for (let i = 0; i < seq.length - 1; i++) (phaseMs[seq[i][0]] ??= []).push(seq[i + 1][1] - seq[i][1]);
    }
    const byType: Record<string, { ok: number; ko: number; minutes: number[]; attempts: number[] }> = {};
    for (const r of finished) {
      const type = this.tickets.get(r.ticketId)?.type ?? "?";
      const x = (byType[type] ??= { ok: 0, ko: 0, minutes: [], attempts: [] });
      if (r.status === "ok") { x.ok++; x.attempts.push(r.attempt); } else x.ko++;
      if (r.endedAt) x.minutes.push((r.endedAt - r.startedAt) / 60000);
    }
    const days: Record<string, { ok: number; ko: number; runMinutes: number }> = {};
    for (const r of finished) {
      if (!r.endedAt) continue;
      const d = new Date(r.endedAt).toISOString().slice(0, 10);
      const x = (days[d] ??= { ok: 0, ko: 0, runMinutes: 0 });
      if (r.status === "ok") x.ok++; else x.ko++;
      x.runMinutes += (r.endedAt - r.startedAt) / 60000;
    }
    const gates: Record<string, { runs: number; fails: number; ms: number[] }> = {};
    for (const r of runs) for (const g of r.gates ?? []) {
      const x = (gates[g.name] ??= { runs: 0, fails: 0, ms: [] });
      x.runs++;
      if (!g.ok) x.fails++;
      x.ms.push(g.durationMs);
    }
    const work = this.tickets.list().filter((t) => !NOT_WORK.includes(t.type));
    const first = runs.reduce((a, r) => Math.min(a, r.startedAt), Date.now());
    return {
      since: this.metrics.since,
      inference: {
        total: withRates(sum(Object.values(this.metrics.byRole))),
        byRole: Object.fromEntries(Object.entries(this.metrics.byRole).map(([k, v]) => [k, withRates(v)])),
        byDay: Object.entries(this.metrics.byDay).sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...withRates(v) })),
      },
      runs: {
        total: runs.length,
        running: runs.filter((r) => r.status === "running").length,
        ok: runs.filter((r) => r.status === "ok").length,
        ko: runs.filter((r) => r.status === "ko").length,
        tokens: runs.reduce((a, r) => ({ input: a.input + r.tokens.input, output: a.output + r.tokens.output }), { input: 0, output: 0 }),
        wallHours: runs.length ? +((Date.now() - first) / 3_600_000).toFixed(1) : 0,
        workerHours: +(finished.reduce((a, r) => a + ((r.endedAt ?? r.startedAt) - r.startedAt), 0) / 3_600_000).toFixed(1),
        phases: Object.fromEntries(PHASES.map((p) => [p, { medianMs: med(phaseMs[p] ?? []), totalMs: (phaseMs[p] ?? []).reduce((a, b) => a + b, 0) }])),
        byType: Object.fromEntries(Object.entries(byType).map(([k, x]) => [k, {
          ok: x.ok, ko: x.ko, medianMinutes: med(x.minutes), firstTryRate: x.attempts.length ? +(x.attempts.filter((a) => a === 1).length / x.attempts.length).toFixed(2) : null,
        }])),
        byDay: Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).map(([day, x]) => ({ day, ...x, runMinutes: Math.round(x.runMinutes) })),
        gates: Object.fromEntries(Object.entries(gates).map(([k, x]) => [k, { runs: x.runs, fails: x.fails, medianMs: med(x.ms) }])),
      },
      tickets: {
        byStatus: Object.fromEntries([...new Set(work.map((t) => t.status))].map((st) => [st, work.filter((t) => t.status === st).length])),
        total: work.length,
      },
    };
  }

  protected changedTimer?: NodeJS.Timeout;
  emitChanged() {
    this.changedTimer ??= setTimeout(() => {
      this.changedTimer = undefined;
      this.emit("changed");
    }, 250);
  }

  protected timelineDirty?: NodeJS.Timeout;
  event(ticketId: string | null, kind: string, level: TimelineEvent["level"], message: string) {
    const e: TimelineEvent = { at: Date.now(), ticketId, kind, level, message };
    this.timeline.push(e);
    if (this.timeline.length > 500) this.timeline.splice(0, this.timeline.length - 500);
    console.log(`[${level}] ${ticketId ?? "factory"} · ${message}`);
    this.emit("timeline", e);
    this.timelineDirty ??= setTimeout(() => {
      this.timelineDirty = undefined;
      if (this.closing) return;
      void this.harness.commit(async (tx) => {
        (await tx.doc(Timeline)).items = clone(this.timeline);
      }, ctx);
    }, 1000);
  }

  getTimeline() {
    return this.timeline;
  }
  allRuns() {
    return [...this.runs.values()].sort((a, b) => b.startedAt - a.startedAt);
  }
  runsOf(ticketId: string) {
    return this.allRuns().filter((r) => r.ticketId === ticketId);
  }
  activeRunOf(ticketId: string) {
    return this.allRuns().find((r) => r.ticketId === ticketId && r.status === "running");
  }
  agentInfo(cid: number) {
    return this.agents.get(cid);
  }
  milestoneGates() {
    return this.milestones;
  }

  protected runOfConversation(cid: number): Run | undefined {
    for (const r of this.runs.values())
      if (r.worker.conversationId === cid || r.reviews.some((x) => x.conversationId === cid)) return r;
    return undefined;
  }

  protected async saveRun(r: Run) {
    this.runs.set(r.id, r);
    await this.harness.commit(async (tx) => {
      (await tx.doc(Runs)).items[r.id] = clone(r);
    }, ctx);
    this.emitChanged();
  }

  protected async setPhase(r: Run, phase: RunPhase) {
    r.phase = phase;
    r.phaseTimes[phase] = Date.now();
    await this.saveRun(r);
  }

  // ================================================================ conversations

  /** Crée une conversation d'agent exactement une fois : son id est enregistré par `attach` dans le même commit. */
  protected async newConversation(o: {
    role: Role; title: string; ticketId: string | null; cwd: string; spec?: AgentSpec & Record<string, unknown>; thinking?: Thinking | null;
    provider?: string; model?: string | null; attach: (cid: number) => void; infoRole?: AgentInfo["role"];
  }): Promise<number> {
    const cid = await this.harness.commit(async (tx) => {
      const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await this.kit.configureNew(tx, Number(c.id), { role: o.role, spec: o.spec, cwd: o.cwd, thinking: o.thinking, provider: o.provider, model: o.model, title: o.title });
      const info: AgentInfo = { conversationId: Number(c.id), role: o.infoRole ?? o.role, title: o.title, ticketId: o.ticketId };
      (await tx.doc(Agents)).items[String(c.id)] = info;
      return Number(c.id);
    }, ctx);
    this.agents.set(cid, { conversationId: cid, role: o.infoRole ?? o.role, title: o.title, ticketId: o.ticketId });
    o.attach(cid);
    return cid;
  }

  async conversation(cid: number): Promise<Conversation> {
    const c = await this.harness.conversation(cid as ConversationId, ctx);
    if (!c) throw new Error(`Conversation inconnue : ${cid}`);
    return c;
  }

  /** Soumet (exactement une fois grâce au requestId) puis attend la réponse, au plus `timeoutMs` (borné par le sémaphore LLM). */
  protected async ask(cid: number, content: UserInput, requestId: string, timeoutMs: number): Promise<string> {
    return this.llmSem.run(async () => {
      const c = await this.conversation(cid);
      const submission = await c.submit({ type: "input", content, requestId, whenBusy: "followUp" }, ctx);
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs)));
      const settled = await Promise.race([submission.wait(ctx), timeout]);
      clearTimeout(timer);
      if (settled === "timeout") {
        await c.abort(ctx).catch(() => {});
        return "timeout";
      }
      return settled.status === "done" ? "done" : `unanswered: ${(settled as { reason?: string }).reason ?? "?"}`;
    });
  }

  /** Conversation du doctor : uniquement des outils de lecture des tickets. */
  async doctorId(): Promise<number> {
    if (!this.doctorOpening) this.doctorOpening = this.openDoctor().finally(() => { this.doctorOpening = undefined; });
    return this.doctorOpening;
  }

  private async openDoctor(): Promise<number> {
    if (!this.m.models.roles.doctor) throw new Error("Le rôle doctor doit être inclus dans les rôles du manifeste de cette factory.");
    const id = this.settings.doctorConversationId;
    const existing = id ? await this.harness.conversation(id as ConversationId, ctx) : null;
    if (existing && id) {
      await existing.configure({ tools: this.kit.toolsFor("doctor"), instructions: this.kit.instructions("doctor"), extensions: this.kit.extensions }, ctx);
      return id;
    }
    const cid = await this.newConversation({ role: "doctor", title: "Factory Doctor", ticketId: null, cwd: this.m.root,
      attach: (value) => { this.settings.doctorConversationId = value; } });
    await this.saveSettings();
    return cid;
  }

  async doctorMessage(text: string) {
    const cid = await this.doctorId();
    const c = await this.conversation(cid);
    await c.submit({ type: "input", content: text, requestId: `doctor:${Date.now()}:${Math.random()}`, whenBusy: "followUp" }, ctx);
    return cid;
  }

  // ================================================================ pilote

  protected async ensurePilot() {
    const existing = this.settings.pilotConversationId ? await this.harness.conversation(this.settings.pilotConversationId as ConversationId, ctx) : null;
    if (existing) {
      // Un pilote créé par une version précédente reçoit les outils, consignes, tableau de bord et réglages actuels.
      await existing.configure({
        model: { provider: this.m.models.roles.pilote.provider ?? PROVIDER, modelId: this.m.models.roles.pilote.model },
        extensions: this.kit.extensions, compaction: this.kit.pilotCompaction(),
        tools: this.kit.toolsFor("pilote"), instructions: this.kit.instructions("pilote"),
      }, ctx);
      return;
    }
    this.needsKickoff = true;
    await this.newConversation({
      role: "pilote",
      title: "Pilote",
      ticketId: null,
      cwd: this.m.root,
      attach: (cid) => (this.settings.pilotConversationId = cid),
    });
    await this.saveSettings();
  }

  /**
   * Tableau de bord du pilote : son rôle en une phrase et l'état de la factory, calculés par le code. Rendu avant chaque
   * requête et réécrit en entier après une compaction : quoi que le résumé ait perdu, le pilote sait qui il est et où
   * en est le projet. Court et sans valeur qui bouge à chaque seconde (une mise à jour n'est envoyée que s'il change).
   */
  protected pilotBoard(): string {
    const all = this.tickets.list();
    const work = all.filter((t) => !NOT_WORK.includes(t.type));
    const cur = this.currentMilestone();
    const ms = cur ? this.m.tickets.milestones.find((x) => x.id === cur) : undefined;
    const count = (st: string) => work.filter((t) => t.status === st).length;
    const line = (t: Ticket) => `- ${t.id} ${t.title.slice(0, 90)}${t.milestone ? ` (${t.milestone})` : ""}`;
    const list = (title: string, ts: Ticket[], max = 10) =>
      ts.length ? [`${title} (${ts.length}) :`, ...ts.slice(0, max).map(line), ...(ts.length > max ? [`- … et ${ts.length - max} autres (lister_tickets)`] : [])] : [];
    const gates = this.m.tickets.milestones.map((x) => `${x.id} ${({ a_venir: "à venir", en_cours: "en cours", test_humain: "test humain", valide: "validé" } as Record<string, string>)[this.milestones.get(x.id)?.status ?? "a_venir"]}`);
    return [
      `Tu es le PILOTE (superviseur) de la factory du projet « ${this.m.project.name} ». Tu ne codes pas : tu découpes le travail en tickets, ` +
        `tu débloques les échecs, tu vérifies les jalons et tu transformes chaque retour de l'humain en tickets. Ton rôle complet et tes règles sont dans <instructions>.`,
      `Ce tableau est recalculé par la factory avant chacune de tes requêtes : il fait foi, même si le début de ta conversation a été résumé. ` +
        `En cas de doute sur un ticket, relis-le (lire_ticket) avant d'agir.`,
      "",
      `Phase : ${this.phase}. Jalon courant : ${ms ? `${ms.id} — ${ms.title}` : "aucun"}. Jalons : ${gates.join(", ") || "aucun"}.`,
      `Tickets de travail : ${count("termine")} terminés, ${count("en_cours") + count("verification") + count("revue")} dans la factory, ${count("pret")} prêts, ` +
        `${count("brouillon")} brouillons, ${count("bloque")} bloqués, ${count("abandonne")} abandonnés.`,
      ...list("Attendent l'humain (test_humain)", all.filter((t) => t.status === "test_humain")),
      ...list("Bloqués : à replanifier par toi", work.filter((t) => t.status === "bloque")),
      ...list("Dans la factory", work.filter((t) => FACTORY_STATUSES.includes(t.status))),
      ...list("Brouillons à compléter", work.filter((t) => t.status === "brouillon"), 6),
    ].join("\n");
  }

  /** Un événement pour le pilote : soumis une seule fois (requestId), mis en file s'il est occupé. */
  async tellPilot(requestId: string, content: string | UserInput) {
    // Le superviseur n'entre en projet qu'en production : avant, la conception et l'architecture sont l'affaire de l'humain.
    if (!this.producing) return void this.event(null, "pilote", "info", `message au pilote ignoré (phase ${this.phase})`);
    const c = await this.conversation(this.pilotId);
    await c.submit({ type: "input", content, requestId, whenBusy: "followUp" }, ctx);
    this.emitChanged();
  }

  async pilotBusy(): Promise<boolean> {
    const c = await this.conversation(this.pilotId);
    const w = await c.watch(ctx, { min: 1, max: 2 });
    try {
      const live = (w.value.docs as Record<string, unknown>)["pi.live"] as { run?: unknown } | undefined;
      return Boolean(live?.run);
    } finally {
      await w.stop();
    }
  }

  /** L'humain vide le contexte du pilote : nouvelle conversation (outils, consignes et tableau de bord conservés), l'ancienne ne sert plus de mémoire au modèle. */
  async resetPilot() {
    const cid = this.settings.pilotConversationId;
    if (!cid) throw new Error("Pas de pilote : aucun projet ouvert.");
    const c = await this.conversation(cid);
    await c.reset(
      "L'humain vient de vider ton contexte : tu repars d'une page blanche. Ton tableau de bord (recalculé avant chaque requête) fait foi ; " +
        "ne présume plus rien de nos échanges passés, relis les tickets (lire_ticket) avant d'agir.",
      ctx,
    );
    this.event(null, "pilote", "info", "contexte du pilote vidé par l'humain");
    this.emitChanged();
  }

  protected onTicketCreated(t: Ticket, by?: string) {
    this.emitChanged();
    if (by === "pilote" || by === "usine" || isExternalAssignee(t.assignee) || (by?.startsWith("externe") && t.status !== "brouillon")) return;
    if (t.status === "brouillon" && !NOT_WORK.includes(t.type))
      void this.tellPilot(
        `nouveau:${t.id}`,
        `Nouveau ticket ouvert par l'humain : ${t.id} « ${t.title} » (type ${t.type}${t.milestone ? `, jalon ${t.milestone}` : ""}).\n` +
          `Lis-le (lire_ticket). S'il tient en 1 à 4 fichiers : réécris-le au format ouvrier et passe-le « pret » (modifier_ticket). ` +
          `Sinon : passe-le en type epic et crée les tickets enfants (contrats d'abord, avec dependances et parent ${t.id}). ` +
          `S'il manque une décision de design : demander_humain.`,
      );
  }

  // ================================================================ projet : conception → architecture → production

  get phase(): Phase {
    return this.project.phase;
  }
  get cycle(): number {
    return this.project.cycle ?? 1;
  }
  /** La production a commencé un jour : elle continue pendant une conception de suite (le projet existant n'attend pas). */
  get producing(): boolean {
    return this.phase === "production" || this.cycle > 1;
  }
  projectState(): ProjectState {
    return this.project;
  }

  protected async saveProject(mut: (s: ProjectState) => void) {
    mut(this.project);
    await this.harness.commit(async (tx) => Object.assign(await tx.doc(ProjectDoc), clone(this.project)), ctx);
    this.emitChanged();
  }

  get concepteurId(): number | null {
    return this.project.conceptionConversationId;
  }

  protected async ensureConcepteur() {
    const cid = this.project.conceptionConversationId;
    const existing = cid ? await this.harness.conversation(cid as ConversationId, ctx) : null;
    if (existing) {
      // Extensions, outils et consignes ajoutés depuis sa création (mesures, suite du projet…).
      await existing.configure({ model: { provider: this.m.models.roles.concepteur.provider ?? PROVIDER, modelId: this.m.models.roles.concepteur.model }, extensions: this.kit.extensions, tools: this.kit.toolsFor("concepteur"), instructions: this.kit.instructions("concepteur") }, ctx);
      return;
    }
    let created = 0;
    await this.newConversation({
      role: "concepteur", title: "Concepteur", ticketId: null, cwd: this.m.root,
      attach: (id) => (created = id),
    });
    await this.saveProject((s) => (s.conceptionConversationId = created));
    this.event(null, "conception", "info", "agent concepteur créé : l'entretien commence dès que le modèle répond");
  }

  protected listDir(rel: string) {
    const dir = join(this.m.root, rel);
    return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((f) => !basename(f).startsWith(".") && statSync(join(dir, f)).isFile()) : [];
  }

  /** Premier message du concepteur (requestId fixe : envoyé une seule fois). */
  protected async conceptionKickoff() {
    const refs = this.listDir("docs/reference");
    const assets = this.listDir("assets_utilisateur");
    await this.tellConcepteur(
      "conception:demarrage",
      `Nouveau projet : « ${this.m.project.name} »${this.m.project.description ? ` — ${this.m.project.description}` : ""}.\n\n` +
        (refs.length
          ? `L'humain a fourni des documents de référence (docs/reference/) : lis-les TOUS d'abord, puis pré-remplis la conception avec ce qu'ils disent et pose tes questions seulement sur ce qui manque, est ambigu ou à confirmer :\n${refs.map((f) => `- docs/reference/${f}`).join("\n")}\n\n`
          : "Aucun document de référence : tout part de l'entretien.\n\n") +
        (assets.length ? `Fichiers déjà fournis (assets_utilisateur/) :\n${assets.map((f) => `- assets_utilisateur/${f}`).join("\n")}\n\n` : "") +
        `Commence l'entretien.`,
    );
  }

  async tellConcepteur(requestId: string, content: string | UserInput) {
    const cid = this.project.conceptionConversationId;
    if (!cid) throw new Error("Pas de concepteur pour ce projet.");
    const c = await this.conversation(cid);
    await c.submit({ type: "input", content, requestId, whenBusy: "followUp" }, ctx);
    this.emitChanged();
  }

  conceptionView() {
    const s = this.project;
    return {
      phase: s.phase,
      conversationId: s.conceptionConversationId,
      sections: sectionStatus(this.m),
      design: designView(this.m),
      jalons: this.m.tickets.milestones,
      questions: s.questions,
      assets: s.assets,
      problemes: s.phase === "conception" ? conceptionProblems(this.m, s) : [],
      submittedAt: s.submittedAt,
      approvedAt: s.approvedAt,
      rejections: s.rejections,
      architectureTicket: s.architectureTicket,
      cycle: s.cycle ?? 1,
      cycles: this.cyclesView(),
      milestoneCycles: Object.fromEntries(this.m.tickets.milestones.map((x) => [x.id, s.milestoneCycles?.[x.id] ?? 1])),
      lockedMilestones: s.lockedMilestones ?? [],
      references: this.listDir("docs/reference"),
      fichiers: this.listDir("assets_utilisateur"),
    };
  }

  protected requirePhase(...ok: Phase[]) {
    if (!ok.includes(this.phase)) throw new Error(`Impossible en phase « ${this.phase} ».`);
  }

  async updateDesign(cycle:number, changes:DesignChange[]) {
    await this.mainLock.lock(async () => {
      if (cycle !== this.cycle) throw new DesignConflict("Le cycle a changé. Recharge la conception.");
      const plan = planDesign(this.m,changes);
      await applyDesign(this.m,this.git,plan);
      await this.saveProject(s => {
        s.manualDocs = [...new Set([...(s.manualDocs ?? []), ...plan.edited])];
        detachAssets(s,plan.removed);
      });
      this.event(null,"conception","ok", `${changes.length} modification(s) validée(s) par l’humain`);
    });
    return this.conceptionView();
  }

  async answerQuestions(answers: Record<string, unknown>) {
    this.requirePhase("conception");
    const q = this.project.questions;
    if (!q) throw new Error("Aucune question en attente.");
    await this.saveProject((s) => (s.questions = null));
    await this.tellConcepteur(`reponses:${q.askedAt}`, answersMessage(q, answers));
  }

  /**
   * Enregistre un fichier envoyé par l'humain ; renvoie son chemin relatif au dépôt.
   * - « asset » : un fichier du projet (modèle, texture, référence de style…) → assets_utilisateur/, commité tout de suite
   *   (la branche principale reste propre : un fichier non suivi bloquerait les fusions).
   * - « piece » : une pièce jointe de retour (capture de bug, photo pour le pilote) → <données>/pieces/, hors git,
   *   supprimée après 30 jours.
   */
  async saveUpload(name: string, data: Buffer, kind: "asset" | "piece" = "asset"): Promise<string> {
    const safe = basename(name).replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "") || "fichier";
    const dir = kind === "piece" ? join(this.m.factory.data, "pieces") : join(this.m.root, "assets_utilisateur");
    mkdirSync(dir, { recursive: true });
    let file = safe;
    for (let i = 2; existsSync(join(dir, file)); i++) file = safe.replace(/(\.[^.]*)?$/, `-${i}$1`);
    writeFileSync(join(dir, file), data);
    if (kind === "piece" && isVideoPath(file) && extname(file).toLowerCase() !== ".mp4" && findFfmpeg()) {
      const mp4Base = safe.replace(/\.[^.]+$/, "") + ".mp4";
      let mp4File = mp4Base;
      for (let i = 2; existsSync(join(dir, mp4File)); i++) mp4File = mp4Base.replace(/\.mp4$/, `-${i}.mp4`);
      const mp4Abs = join(dir, mp4File);
      const tr = await transcodeVideoToMp4(join(dir, file), mp4Abs, { maxSeconds: 30 });
      if (tr.ok) {
        rmSync(join(dir, file), { force: true });
        file = mp4File;
      } else {
        rmSync(mp4Abs, { force: true });
      }
    }
    const rel = relative(this.m.root, join(dir, file));
    if (kind === "asset") await this.mainLock.lock(() => this.git.commitPaths([rel], `assets : ${file} (fourni par l'humain)`));
    this.event(null, "assets", "info", `${kind === "piece" ? "pièce jointe" : "asset"} reçu : ${rel}`);
    return rel;
  }

  /** Les pièces jointes de retour (hors git) sont gardées 30 jours. */
  protected cleanPieces() {
    const dir = join(this.m.factory.data, "pieces");
    if (!existsSync(dir)) return;
    const limit = Date.now() - 30 * 24 * 3600 * 1000;
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).mtimeMs < limit) rmSync(p, { force: true });
    }
  }

  async answerAssets(decisions: { id: string; decision: AssetRequest["decision"]; fichiers?: string[]; note?: string | null }[]) {
    this.requirePhase("conception", "validation_conception");
    const supplied = new Set(designView(this.m).supplied.map(f=>f.path));
    for (const d of decisions) {
      const a = this.project.assets.find((x) => x.id === d.id);
      if (!a) throw new Error(`Asset inconnu : ${d.id}`);
      if (d.fichiers && (!Array.isArray(d.fichiers) || d.fichiers.some(path =>
        !supplied.has(path) && !a.fichiers.includes(path))))
        throw new Error("Un fichier fourni n’est plus disponible.");
      if (d.decision === "fichier" && !(d.fichiers ?? a.fichiers).length) throw new Error(`${d.id} : envoie d'abord le fichier.`);
    }
    await this.saveProject((s) => {
      for (const d of decisions) {
        const a = s.assets.find((x) => x.id === d.id)!;
        a.decision = d.decision;
        if (d.fichiers) a.fichiers = d.fichiers;
        if (d.note !== undefined) a.note = d.note;
      }
    });
    const touched = this.project.assets.filter((a) => decisions.some((d) => d.id === a.id));
    if (this.phase === "conception") await this.tellConcepteur(`assets:${Date.now()}`, assetsMessage(touched));
  }

  async conceptionMessage(text: string, media: string[] = []) {
    this.requirePhase("conception", "validation_conception");
    if (this.phase === "validation_conception") await this.saveProject((s) => (s.phase = "conception"));
    const body = text || "(voir les médias joints)";
    const head = `Message de l'humain : ${body}`;
    const cid = this.project.conceptionConversationId;
    const content = media.length
      ? await this.withMedia(head, media, { supportsVideo: cid ? this.conversationSupportsVideo(cid) : false })
      : head;
    await this.tellConcepteur(`humain:${Date.now()}`, content);
  }

  async rejectConception(note: string) {
    this.requirePhase("validation_conception");
    if (!note.trim()) throw new Error("Dis ce qui ne va pas (note obligatoire).");
    await this.saveProject((s) => {
      s.phase = "conception";
      s.rejections.push(note.trim());
    });
    this.event(null, "conception", "warn", `conception refusée : ${note}`);
    await this.tellConcepteur(
      `refus:${this.project.rejections.length}`,
      `L'humain refuse la conception : « ${note.trim()} ».\nCorrige les sections concernées (pose des questions si besoin), puis soumets à nouveau.`,
    );
  }

  /**
   * Insère un nouveau jalon après `afterId` (par défaut juste après le jalon en cours).
   * Refuse toute insertion avant un jalon déjà commencé ou validé.
   */
  async insertMilestone(input: InsertMilestoneInput): Promise<MilestoneDef> {
    const startedIds = new Set<string>();
    const allTickets = this.tickets.list();
    for (const x of this.m.tickets.milestones) {
      if (
        (this.milestones.get(x.id)?.status ?? "a_venir") !== "a_venir" ||
        allTickets.some((t) => t.milestone === x.id && !NOT_WORK.includes(t.type)) ||
        (this.project.lockedMilestones ?? []).includes(x.id)
      ) {
        startedIds.add(x.id);
      }
    }
    const afterId =
      input.afterId !== undefined
        ? input.afterId
        : (this.currentMilestone() ??
          [...this.m.tickets.milestones].reverse().find((x) => startedIds.has(x.id))?.id ??
          this.m.tickets.milestones.at(-1)?.id ??
          null);

    const nextList = insertMilestoneInList(
      this.m.tickets.milestones,
      { id: input.id, title: input.title, objectif: input.objectif, sortie: input.sortie },
      afterId,
      startedIds,
    );
    writeMilestonesFiles(this.m, nextList);
    const inserted = nextList.find((x) => x.id === input.id.trim())!;

    await this.saveProject((s) => {
      const map = { ...(s.milestoneCycles ?? {}) };
      for (const x of nextList) map[x.id] ??= s.cycle ?? 1;
      if (s.phase === "conception" || s.phase === "validation_conception") {
        map[inserted.id] = s.cycle ?? 1;
      } else {
        map[inserted.id] = afterId ? (map[afterId] ?? (s.cycle ?? 1)) : (s.cycle ?? 1);
      }
      s.milestoneCycles = map;
    });

    if (this.producing || this.phase === "architecture" || this.phase === "production") {
      await this.mainLock.lock(() =>
        this.git.commitPaths([basename(this.m.file), "docs/conception/11-jalons.md"], `conception : ajout du jalon ${inserted.id} (${inserted.title})`),
      );
    }

    this.event(null, "jalon", "ok", `nouveau jalon ${inserted.id} (${inserted.title}) inséré ${afterId ? `après ${afterId}` : "en début de liste"}`);
    this.emitChanged();

    if (input.notify !== false) {
      const details = [
        inserted.objectif ? `Objectif : ${inserted.objectif}` : null,
        inserted.sortie?.length ? `Critères de sortie :\n${inserted.sortie.map((c) => `- ${c}`).join("\n")}` : null,
      ]
        .filter(Boolean)
        .join("\n");
      const suffix = details ? `\n\n${details}` : "";

      if (this.phase === "production") {
        const idx = nextList.findIndex((x) => x.id === inserted.id);
        const prevAllValid = nextList.slice(0, idx).every((x) => this.milestones.get(x.id)?.status === "valide");
        const cur = this.currentMilestone() ?? afterId;
        if (prevAllValid) {
          await this.tellPilot(
            `jalon-insere:${inserted.id}:${Date.now()}`,
            `L'humain a inséré un nouveau jalon ${inserted.id} (${inserted.title}) ${afterId ? `juste après ${afterId}` : "en tête de liste"}, et tous les jalons précédents sont validés.${suffix}\n\n` +
              `Planifie maintenant le jalon ${inserted.id} : relis docs/conception/11-jalons.md et docs/architecture.md, puis crée les tickets (contrats d'abord, dépendances, couverture de tous les critères de sortie).`,
          );
        } else {
          await this.tellPilot(
            `jalon-insere:${inserted.id}:${Date.now()}`,
            `L'humain a inséré un nouveau jalon ${inserted.id} (${inserted.title}) ${afterId ? `juste après ${afterId}` : "en tête de liste"} (dans usine.yaml et docs/conception/11-jalons.md).${suffix}\n\n` +
              `Termine d'abord le jalon en cours (${cur ?? "actuel"}). Tu planifieras ${inserted.id} juste après la validation de ${afterId ?? cur ?? "ce jalon"}, avant les jalons suivants.`,
          );
        }
      } else if (this.phase === "conception" && this.project.conceptionConversationId != null) {
        await this.tellConcepteur(
          `jalon-insere:${inserted.id}:${Date.now()}`,
          `L'humain a ajouté le jalon ${inserted.id} (${inserted.title}) ${afterId ? `après ${afterId}` : "en début de liste"} dans usine.yaml et docs/conception/11-jalons.md.${suffix}\n\n` +
            `Intègre-le dans ta conception et veille à le conserver tel quel si tu appelles definir_jalons.`,
        );
      }
    }

    return inserted;
  }

  /**
   * Continuer le projet : un nouveau cycle de conception à partir de la production. La production en cours continue ;
   * le concepteur reprend l'entretien sur la suite, met à jour la conception et ajoute des jalons. Les jalons déjà
   * commencés ou validés sont figés.
   */
  async continueConception(intent: string) {
    this.requirePhase("production");
    if (!intent.trim()) throw new Error("Dis ce que tu veux pour la suite du projet (intention obligatoire).");
    const n = this.cycle + 1;
    const now = Date.now();
    const started = new Set(this.tickets.list().filter((t) => t.milestone && !NOT_WORK.includes(t.type)).map((t) => t.milestone as string));
    const locked = this.m.tickets.milestones
      .filter((x) => started.has(x.id) || (this.milestones.get(x.id)?.status ?? "a_venir") !== "a_venir")
      .map((x) => x.id);
    await this.saveProject((s) => {
      s.phase = "conception";
      s.cycle = n;
      s.manualDocs = [];
      s.cycleStartedAt = now;
      s.lockedMilestones = locked;
      s.cycleMilestones = this.m.tickets.milestones.map((x) => x.id);
      s.questions = null;
      s.submittedAt = null;
      s.approvedAt = null;
      s.rounds = 0;
      // Le cycle 1 (création du projet) est noté la première fois, avec ce qu'on sait de lui.
      const prev = s.cycles?.length ? s.cycles : [{ n: 1, intent: "Création du projet", startedAt: 0, approvedAt: s.approvedAt, architectureTicket: s.architectureTicket }];
      const map = { ...(s.milestoneCycles ?? {}) };
      for (const x of this.m.tickets.milestones) map[x.id] ??= n - 1;
      s.milestoneCycles = map;
      s.cycles = [...prev, { n, intent: intent.trim(), startedAt: now, approvedAt: null, architectureTicket: null }];
    });
    await this.ensureConcepteur();
    const gates = this.m.tickets.milestones.map((x) => `- ${x.id} ${x.title} : ${this.milestones.get(x.id)?.status ?? "a_venir"}${locked.includes(x.id) ? " (figé)" : ""}`).join("\n");
    const done = this.tickets.list().filter((t) => t.status === "termine" && !NOT_WORK.includes(t.type)).length;
    this.event(null, "conception", "ok", `suite du projet : cycle de conception ${n} ouvert`);
    await this.tellConcepteur(
      `cycle:${n}`,
      `Le projet « ${this.m.project.name} » existe et continue : cycle de conception ${n}. La production continue pendant ce temps.\n\n` +
        `Ce que l'humain veut pour la suite : « ${intent.trim()} »\n\n` +
        `État : ${done} tickets terminés. Jalons :\n${gates || "(aucun)"}\n\n` +
        `1. Relis docs/conception/ (00-resume.md d'abord), docs/architecture.md et docs/plan.md : c'est le projet tel qu'il est prévu ; le code est dans le dépôt.\n` +
        `2. Pose tes questions sur la suite (poser_questions) : ce qui change, ce qui s'ajoute, ce qui est retiré, avec des chiffres. Demande les assets nouveaux s'il en faut (demander_assets).\n` +
        `3. Mets à jour les sections concernées (ecrire_section : réécris la section entière, en gardant ce qui reste vrai).\n` +
        `4. definir_jalons : donne seulement les jalons à venir ; les jalons figés sont gardés tels quels en tête de liste. Nouveaux identifiants à la suite (ex. après M8 : M9, M10).\n` +
        `5. soumettre_conception avec un résumé du projet complet et de ce que ce cycle change.`,
    );
  }

  /**
   * Les cycles du projet, pour l'interface : intention, dates, état, jalons, tickets. Le cycle 1 existe toujours (création).
   * Un ticket appartient au cycle de son jalon ; sans jalon, au cycle de son ticket d'architecture, sinon au cycle où il a
   * été créé (dates de début des cycles).
   */
  cyclesView() {
    const s = this.project;
    const cur = s.cycle ?? 1;
    const list = s.cycles?.length
      ? s.cycles
      : [{ n: 1, intent: "Création du projet", startedAt: 0, approvedAt: s.approvedAt, architectureTicket: s.architectureTicket }];
    const msCycle = (id: string) => s.milestoneCycles?.[id] ?? 1;
    const starts = list.map((c) => ({ n: c.n, at: c.startedAt }));
    const cycleOfTicket = (t: Ticket) => {
      if (t.milestone) return msCycle(t.milestone);
      const arch = list.find((c) => c.architectureTicket === t.id);
      if (arch) return arch.n;
      const created = Date.parse(t.created);
      return [...starts].reverse().find((c) => created >= c.at)?.n ?? 1;
    };
    const all = this.tickets.list();
    return list.map((c) => {
      const milestones = this.m.tickets.milestones.filter((x) => msCycle(x.id) === c.n).map((x) => x.id);
      const tickets = all.filter((t) => cycleOfTicket(t) === c.n);
      const work = tickets.filter((t) => !NOT_WORK.includes(t.type));
      const allValid = milestones.length > 0 && milestones.every((id) => this.milestones.get(id)?.status === "valide");
      // conception | validation_conception | architecture (cycle en cours) ; sinon production, ou termine si tous ses jalons sont validés.
      const etat = c.n === cur && s.phase !== "production" ? s.phase : allValid ? "termine" : "production";
      return {
        n: c.n, intent: c.intent, startedAt: c.startedAt || null, approvedAt: c.approvedAt, architectureTicket: c.architectureTicket ?? null,
        courant: c.n === cur, etat, milestones,
        tickets: tickets.map((t) => t.id),
        progress: { done: work.filter((t) => t.status === "termine").length, total: work.filter((t) => t.status !== "abandonne").length },
      };
    });
  }

  /** Approbation humaine : la conception est commitée, puis le ticket d'architecture est créé (il passe en premier). */
  async approveConception(note: string | null, revision?:string) {
    await this.mainLock.lock(async () => {
      this.requirePhase("validation_conception");
      if (revision !== undefined && revision !== designView(this.m).revision)
        throw new DesignConflict("La conception a changé. Relis-la avant de confirmer.");
      if (this.project.assets.some(a=>a.obligatoire && !a.decision))
        throw new Error("Réponds aux demandes obligatoires avant de valider la conception.");
      await this.git.commitPaths(["docs", basename(this.m.file), "assets_utilisateur"],
        `Conception${this.cycle > 1 ? ` (cycle ${this.cycle})` : ""} approuvée`);
      const design = designView(this.m);
      const handoff = [note, ...(this.project.manualDocs ?? []).map(path => "Relis la correction humaine dans " + path),
        ...design.supplied.filter(a => a.note).map(a => a.path + " — " + a.note)].filter(Boolean).join("\n");
      const t = this.createArchitecture(handoff.slice(0,8000) || null);
      await this.saveProject((s) => {
        s.phase = "architecture";
        s.approvedAt = Date.now();
        s.architectureTicket = t.id;
        const c = s.cycles?.find((x) => x.n === (s.cycle ?? 1));
        if (c) {
          c.approvedAt = s.approvedAt;
          c.architectureTicket = t.id;
        }
      });
      await this.git.commitTickets(`tickets : ${t.id} architecture`);
      this.event(t.id, "conception", "ok", `conception approuvée : ${t.id} (architecture) lancé en premier`);
    });
  }

  /** L'architecture fusionnée : la production commence, le pilote planifie le premier jalon. */
  protected async checkArchitecture() {
    const id = this.project.architectureTicket;
    const t = id ? this.tickets.get(id) : undefined;
    if (!t || t.status !== "termine") return;
    await this.saveProject((s) => (s.phase = "production"));
    this.kit.skills.reload(); // l'architecte a pu ajouter des skills de projet
    this.needsKickoff = true;
    this.event(null, "usine", "ok", "architecture fusionnée : production, le pilote planifie le premier jalon");
  }

  // ================================================================ répartiteur

  protected ticking = false;
  protected async tick() {
    if (this.ticking || this.closing) return;
    this.ticking = true;
    try {
      await this.refreshProviders();
      await this.checkMilestones();
      if (this.phase === "conception" && this.online("concepteur") && !this.conceptionStarted) {
        this.conceptionStarted = true;
        await this.conceptionKickoff();
      }
      if (this.phase === "architecture") await this.checkArchitecture();
      if (this.needsKickoff && this.model.ok && this.phase === "production") {
        // Attend que le modèle réponde : un premier message perdu ne serait jamais renvoyé (requestId).
        this.needsKickoff = false;
        await this.kickoff();
      }
      if (!this.online("ouvrier")) return;
      const activeRuns = this.allRuns().filter((r) => r.status === "running");
      let free = this.parallel - activeRuns.length - this.childActivity();

      // 1. Usine principale (uniquement si non en pause).
      if (!this.settings.paused && free > 0 && !((this.phase === "conception" || this.phase === "validation_conception") && !this.producing)) {
        const busyFiles = [
          ...activeRuns.flatMap((r) => this.tickets.get(r.ticketId)?.files ?? []),
          ...this.tickets.list().filter((t) => t.status === "en_cours" && isExternalAssignee(t.assignee)).flatMap((t) => t.files),
        ];
        const current = this.currentMilestone();
        const order = this.m.tickets.milestones.map((x) => x.id);
        const candidates = this.tickets
          .list()
          .filter((t) => t.status === "pret" && !NOT_WORK.includes(t.type) && !this.activeRunOf(t.id) && !isExternalAssignee(t.assignee))
          .filter((t) => this.phase !== "architecture" || t.type === "architecture")
          .filter((t) => this.tickets.blockedBy(t).length === 0)
          .filter((t) => !this.m.factory.milestoneGate || !t.milestone || !current || order.indexOf(t.milestone) <= order.indexOf(current));
        free = await scheduleTickets({
          candidates, busyFiles, free,
          validate: t => this.readiness(t),
          start: t => this.startRun(t),
          reject: (t, problems) => {
            this.tickets.update(t.id, { status: "brouillon" }, "usine", `pas prêt : ${problems.join(" ; ")}`);
            void this.tellPilot(`incomplet:${t.id}:${t.updated}`, `${t.id} était « pret » mais la factory l'a refusé :\n- ${problems.join("\n- ")}\nCorrige-le (modifier_ticket) puis repasse-le « pret ».`);
          },
        });
      }

      await this.dispatchChildren(Math.max(0, free));
    } catch (e) {
      this.event(null, "usine", "error", `répartiteur : ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.ticking = false;
      this.emitChanged();
    }
  }

  /** Premier jalon (dans l'ordre de usine.yaml) qui a des tickets et n'est pas validé. */
  currentMilestone(): string | null {
    for (const ms of this.m.tickets.milestones) {
      const has = this.tickets.list().some((t) => t.milestone === ms.id && !NOT_WORK.includes(t.type));
      if (has && this.milestones.get(ms.id)?.status !== "valide") return ms.id;
    }
    return null;
  }

  protected async saveMilestone(g: MilestoneGate) {
    this.milestones.set(g.id, g);
    await this.harness.commit(async (tx) => {
      (await tx.doc(Milestones)).items[g.id] = clone(g);
    }, ctx);
  }

  protected async autoSnapshotMilestone(msId: string, stage: string) {
    if (this.m.factory.autoSnapshotEvery <= 0) return;
    try {
      await this.mainLock.lock(async () => {
        if ((await this.git.dirtyOutsideTickets()).length) return;
        await this.git.commitTickets(`tickets : snapshot jalon ${msId}`);
        const snap = await this.git.createSnapshot(`Auto jalon ${msId} (${stage})`, `Snapshot automatique jalon ${msId}`, true);
        this.event(null, "snapshot", "info", `snapshot automatique : ${snap.tag}`);
      });
    } catch (e) {
      this.event(null, "snapshot", "warn", `snapshot automatique jalon ${msId} ignoré : ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Vrai si tous les tickets de travail du jalon sont finis (au moins 1 terminé) et que le jalon n'est pas encore validé. */
  milestoneReadyForSheet(msId: string): boolean {
    const gate = this.milestones.get(msId);
    if (gate?.status === "valide") return false;
    const work = this.tickets.list().filter((t) => t.milestone === msId && !NOT_WORK.includes(t.type));
    return work.length > 0 && work.every((t) => ["termine", "abandonne"].includes(t.status)) && work.some((t) => t.status === "termine");
  }

  isGeneratingMilestoneSheet(msId: string): boolean {
    return this.generatingMilestoneSheet.has(msId);
  }

  /** Jalon dont tous les tickets de travail sont terminés : attend la demande manuelle dans l'Arbre (sans auto-générer ni consulter le pilote). */
  protected async checkMilestones() {
    if (!this.producing) return;
    for (const ms of this.m.tickets.milestones) {
      const work = this.tickets.list().filter((t) => t.milestone === ms.id && !NOT_WORK.includes(t.type));
      if (!work.length) continue;
      const gate = this.milestones.get(ms.id) ?? { id: ms.id, status: "a_venir", ticketId: null };
      const allDone = work.every((t) => ["termine", "abandonne"].includes(t.status)) && work.some((t) => t.status === "termine");
      if (gate.status === "test_humain" && gate.ticketId) {
        const t = this.tickets.get(gate.ticketId);
        if (t?.status === "termine") {
          await this.saveMilestone({ ...gate, status: "valide" });
          this.event(null, "jalon", "ok", `jalon ${ms.id} validé par l'humain`);
          await this.autoSnapshotMilestone(ms.id, "validé");
          await this.askPlan(ms.id);
        } else if (t) {
          // La fiche suit le jalon : un correctif livré pendant le test devient un point, sans relancer le pilote automatiquement.
          this.refreshSheet(ms, gate);
        }
        continue;
      }
      if (gate.status === "valide") continue;
      if (!allDone) {
        this.milestoneReadyLogged.delete(ms.id);
        if (gate.status !== "en_cours" && work.some((t) => t.status !== "brouillon")) await this.saveMilestone({ ...gate, status: "en_cours" });
        continue;
      }
      if (!this.m.factory.milestoneGate) {
        await this.saveMilestone({ ...gate, status: "valide" });
        await this.autoSnapshotMilestone(ms.id, "validé");
        await this.askPlan(ms.id);
        continue;
      }
      if (gate.status !== "en_cours") await this.saveMilestone({ ...gate, status: "en_cours" });
      if (!this.milestoneReadyLogged.has(ms.id)) {
        this.milestoneReadyLogged.add(ms.id);
        this.event(null, "jalon", "ok", `jalon ${ms.id} prêt : tous les tickets terminés (génère la fiche de test depuis l'Arbre)`);
        await this.autoSnapshotMilestone(ms.id, "fin de jalon");
      }
    }
  }

  /** Déclenchée sur demande depuis l'Arbre : pré-vérifie (tests unitaires + vidéos fonctionnel), crée/met à jour le ticket de test et demande au pilote la fiche pré-remplie. */
  async generateMilestoneSheet(msId: string) {
    const ms = this.m.tickets.milestones.find((x) => x.id === msId);
    if (!ms) throw new Error(`Jalon inconnu : ${msId}`);
    const work = this.tickets.list().filter((t) => t.milestone === ms.id && !NOT_WORK.includes(t.type));
    if (!work.length) throw new Error(`Le jalon ${msId} n'a aucun ticket de travail.`);
    const notDone = work.filter((t) => !["termine", "abandonne"].includes(t.status));
    if (notDone.length) {
      throw new Error(`Jalon ${msId} non terminé (${notDone.slice(0, 4).map((t) => t.id).join(", ")} encore en cours).`);
    }
    const existingGate = this.milestones.get(msId) ?? { id: msId, status: "en_cours" as const, ticketId: null };
    if (existingGate.status === "valide") throw new Error(`Le jalon ${msId} est déjà validé.`);

    if (this.generatingMilestoneSheet.has(msId)) {
      return { milestone: msId, ticketId: existingGate.ticketId, generating: true, validation: this.milestoneValidation(msId) };
    }

    this.generatingMilestoneSheet.add(msId);
    try {
      let ticket = existingGate.ticketId ? this.tickets.get(existingGate.ticketId) : undefined;
      if (!ticket || ticket.status === "abandonne") {
        ticket = this.tickets.create(
          {
            title: `Test humain ${ms.id} : ${ms.title}`,
            type: "test_humain",
            status: "test_humain",
            milestone: ms.id,
            assignee: "humain",
            body: renderSheet(ms, this.tickets.list(), this.validatedBefore(ms.id), existingGate.sheet, undefined, existingGate.autoCheck),
          },
          "usine",
        );
      } else if (ticket.status !== "test_humain") {
        ticket = this.tickets.update(ticket.id, { status: "test_humain", assignee: "humain" }, "usine");
      }

      let gate: MilestoneGate = { ...existingGate, status: "test_humain", ticketId: ticket.id };
      await this.saveMilestone(gate);
      this.event(ticket.id, "jalon", "info", `jalon ${ms.id} : génération de la fiche de test et pré-vérifications automatiques`);

      const autoCheck = await this.runMilestoneAutoChecks(ms);
      gate = { ...(this.milestones.get(msId) ?? gate), status: "test_humain", ticketId: ticket.id, autoCheck };
      await this.saveMilestone(gate);

      const newMedias = autoCheck.videos.filter((v) => v.ok && v.mp4).map((v) => v.mp4);
      if (newMedias.length) {
        const mergedCaptures = [...new Set([...(ticket.captures ?? []), ...newMedias])];
        ticket = this.tickets.update(ticket.id, { captures: mergedCaptures }, "usine");
      }
      this.refreshSheet(ms, gate);

      const { criteres, livres } = sheetItems(ms, this.tickets.list());
      const unitLine = autoCheck.unitTests?.checked
        ? `- Tests unitaires/gate (${autoCheck.unitTests.command}) : ${autoCheck.unitTests.ok ? "OK" : "ÉCHEC"}\n  ${(autoCheck.unitTests.detail || "").replace(/\n/g, " | ").slice(0, 400)}`
        : "- Tests unitaires/gate : aucun test détecté automatiquement.";
      const vidLine = autoCheck.videos.length
        ? autoCheck.videos.map((v) => `- Vidéo ${v.scenario} → ${v.mp4} (${v.ok ? "OK" : `KO : ${v.detail}`})`).join("\n")
        : "- Vidéos fonctionnel pré-enregistrées : aucune.";

      const head =
        `L'humain demande la fiche de test finale du jalon ${ms.id} (${ms.title}) sur ${ticket.id}.\n\n` +
        `Pré-vérifications déjà exécutées par la factory :\n${unitLine}\n${vidLine}\n\n` +
        `Procédure :\n` +
        `1. Lis les critères (docs/conception/11-jalons.md) et les ${livres.length} tickets livrés.\n` +
        `2. Essaie de passer un maximum de critères/scénarios en VÉRIFICATION AUTOMATIQUE avant de solliciter l'humain :\n` +
        `   - Utilise \`${this.testTool}\` si un point est vérifiable par test unitaire/node.\n` +
        `   - Utilise \`${this.videoTool}\` (ou examine les vidéos ci-dessus/jointes et les captures .cache/shots/) pour les points visuels.\n` +
        `   - Réserve \`verification: "humain"\` uniquement aux sensations de projet, appréciation visuelle subjective ou points impossibles à automatiser.\n` +
        `3. Publie la fiche avec \`rediger_fiche_test\` : couvre tous les ${criteres.length} critères (${criteres.map((c) => c.id).join(", ") || "aucun"}) et ${livres.length} tickets (${livres.map((l) => l.id).join(", ") || "aucun"}). ` +
        `Pour chaque scénario, renseigne \`verification\` ('auto_test' | 'auto_video' | 'humain'), \`verdict\` ('ok' | 'ko' | 'a_verifier'), \`preuve\` (résultat factuel) et \`medias\` (chemins .mp4/.png).\n` +
        `4. Ajoute un court résumé dans ${ticket.id} (commenter_ticket).`;

      const rid = `fiche:${ms.id}:demande:${Date.now()}`;
      const payload = newMedias.length
        ? await this.withMedia(head, newMedias, { supportsVideo: this.conversationSupportsVideo(this.pilotId) })
        : head;
      await this.tellPilot(rid, payload);

      return {
        milestone: ms.id,
        ticketId: ticket.id,
        autoCheck,
        validation: this.milestoneValidation(ms.id),
      };
    } finally {
      this.generatingMilestoneSheet.delete(msId);
    }
  }

  /** Jalons validés avant celui-ci (dans l'ordre de usine.yaml) : leurs critères entrent dans la non-régression. */
  protected validatedBefore(id: string) {
    const order = this.m.tickets.milestones;
    return order.slice(0, Math.max(0, order.findIndex((x) => x.id === id))).filter((x) => this.milestones.get(x.id)?.status === "valide");
  }

  /** Demande au pilote la fiche de test d'un jalon (ou de la compléter : missing liste ce qui n'a pas de scénario). */
  protected async askSheet(msId: string, ticketId: string, missing: string[] | null) {
    const ms = this.m.tickets.milestones.find((x) => x.id === msId)!;
    const { criteres, livres } = sheetItems(ms, this.tickets.list());
    // Appelé à chaque tour de l'ordonnanceur : une demande n'est envoyée qu'une fois (le requestId la rend aussi idempotente).
    const rid = missing ? `fiche:${msId}:${missing.join(",")}` : `fiche:${msId}:outil`;
    if (this.sheetAsked.has(rid)) return;
    this.sheetAsked.add(rid);
    if (missing) {
      return this.tellPilot(
        rid,
        `La fiche de test de ${msId} (${ticketId}) n'est plus complète : ${missing.join(", ")} n'ont pas de scénario (nouveaux tickets livrés). ` +
          `Lis ces tickets, puis réécris la fiche entière avec rediger_fiche_test (garde les scénarios existants, ajoute ceux qui manquent).`,
      );
    }
    return this.tellPilot(
      rid,
      `Le jalon ${msId} (${ms.title}) est terminé. L'humain le validera avec la fiche de test de ${ticketId}, qui doit être exhaustive :\n` +
        `1. Lis les critères de sortie (docs/conception/11-jalons.md) et les ${livres.length} tickets livrés visibles en projet (lister_tickets jalon=${msId}, lire_ticket).\n` +
        `2. Regarde les captures des scénarios standard (read sur les PNG de .cache/shots/). Si un défaut est visible, crée un correctif du jalon ${msId}.\n` +
        `3. Écris la fiche avec rediger_fiche_test : des scénarios à jouer, chacun avec ses étapes précises (touches, endroit, ordre des gestes), ` +
        `le résultat attendu (ce qu'on voit, valeurs de l'ATH) et les éléments qu'il couvre. Les ${criteres.length} critères (${criteres.map((c) => c.id).join(", ") || "aucun"}) ` +
        `et les ${livres.length} tickets (${livres.map((l) => l.id).join(", ") || "aucun"}) doivent tous être couverts : l'outil refuse sinon et dit ce qui manque.\n` +
        `4. Ajoute au journal de ${ticketId} (commenter_ticket) un résumé du jalon en 5 lignes.\n` +
        `Ne modifie pas le corps de ${ticketId} avec modifier_ticket : la factory le régénère depuis rediger_fiche_test. Si tu avais déjà écrit des scénarios, reprends-les tels quels dans l'outil.`,
    );
  }

  /** Outil du pilote : vérifie la couverture puis publie la fiche pré-remplie dans le ticket de test du jalon. */
  protected async writeMilestoneSheet(jalon: string, scenarios: Scenario[]): Promise<string> {
    const ms = this.m.tickets.milestones.find((x) => x.id === jalon);
    if (!ms) throw new Error(`Jalon inconnu : ${jalon}`);
    const gate = this.milestones.get(jalon);
    if (gate?.status !== "test_humain" || !gate.ticketId) throw new Error(`Le jalon ${jalon} n'attend pas de test humain (statut ${gate?.status ?? "a_venir"}). Génère d'abord la fiche depuis l'Arbre.`);
    const { criteres, livres } = sheetItems(ms, this.tickets.list());
    const clean: Scenario[] = scenarios.map((s) => {
      const verification = s.verification === "auto_test" || s.verification === "auto_video" ? s.verification : "humain";
      const verdict = s.verdict === "ok" || s.verdict === "ko" ? s.verdict : "a_verifier";
      const medias = Array.isArray(s.medias) ? [...new Set(s.medias.map((p) => String(p || "").trim()).filter(Boolean))] : undefined;
      const preuve = typeof s.preuve === "string" && s.preuve.trim() ? s.preuve.trim() : undefined;
      return {
        couvre: [...new Set(s.couvre.map((c) => c.trim().toUpperCase()))],
        etapes: s.etapes.trim(),
        attendu: s.attendu.trim(),
        verification,
        verdict,
        ...(preuve ? { preuve } : {}),
        ...(medias?.length ? { medias } : {}),
      };
    });
    const problems = sheetProblems([...criteres, ...livres], clean);
    if (problems.length) throw new Error(`Fiche refusée, rien n'est publié :\n- ${problems.join("\n- ")}`);
    const next = { ...gate, sheet: { scenarios: clean, at: new Date().toISOString() } };
    await this.saveMilestone(next);
    const gateTicket = this.tickets.get(gate.ticketId);
    const extraMedias = clean.flatMap((s) => s.medias ?? []);
    if (gateTicket && extraMedias.length) {
      const merged = [...new Set([...(gateTicket.captures ?? []), ...extraMedias])];
      this.tickets.update(gateTicket.id, { captures: merged }, "usine");
    }
    this.refreshSheet(ms, next);
    const prefill = buildPrefillData(ms, this.tickets.list(), next.sheet, next.autoCheck, gate.ticketId);
    this.event(gate.ticketId, "jalon", "ok", `fiche de test ${jalon} : ${clean.length} scénarios (${prefill.summary.autoOk} auto OK, ${prefill.summary.autoKo} auto KO, ${prefill.summary.manual} humain)`);
    return `Fiche publiée dans ${gate.ticketId} : ${clean.length} scénarios couvrant ${criteres.length} critères et ${livres.length} tickets livrés (${prefill.summary.autoOk} pré-vérifiés OK, ${prefill.summary.autoKo} KO, ${prefill.summary.manual} à confirmer).`;
  }

  /** Réécrit la fiche du ticket de test si son contenu a changé (nouveau ticket livré, scénarios réécrits). */
  protected refreshSheet(ms: MilestoneDef, gate: MilestoneGate) {
    const t = gate.ticketId ? this.tickets.get(gate.ticketId) : undefined;
    if (!t || t.status === "termine") return;
    const body = replaceSheet(t.body, renderSheet(ms, this.tickets.list(), this.validatedBefore(ms.id), gate.sheet, t.id, gate.autoCheck));
    if (body !== t.body) this.tickets.update(t.id, { body }, "usine");
  }

  /** Validation d'un jalon : les validations humaines qu'il englobe passent avec lui. */
  protected async validateFolded(t: Ticket) {
    const gate = t.milestone ? this.milestones.get(t.milestone) : undefined;
    if (!gate || gate.ticketId !== t.id) return;
    for (const x of pendingHumanChecks(gate.id, this.tickets.list(), t.id)) {
      await this.action(x.id, "valider", `validé avec le jalon ${gate.id} (${t.id})`);
    }
  }

  /** État de la validation d'un jalon pour l'interface : ticket de test, fiche, pré-remplissage, ce qui bloque le bouton. */
  milestoneValidation(id: string) {
    const gate = this.milestones.get(id);
    if (gate?.status !== "test_humain" || !gate.ticketId) return null;
    const t = this.tickets.get(gate.ticketId);
    let blocker: string | null = null;
    try { if (t) this.checkMilestoneValidation(t); } catch (e) { blocker = e instanceof Error ? e.message : String(e); }
    const ms = this.m.tickets.milestones.find((x) => x.id === id)!;
    const { criteres, livres } = sheetItems(ms, this.tickets.list());
    const prefill = buildPrefillData(ms, this.tickets.list(), gate.sheet, gate.autoCheck, gate.ticketId);
    return {
      ticketId: gate.ticketId,
      sheet: gate.sheet ? { scenarios: gate.sheet.scenarios.length, at: gate.sheet.at } : null,
      criteres: criteres.length,
      livres: livres.length,
      missing: gate.sheet ? uncovered([...criteres, ...livres], gate.sheet.scenarios).map((x) => x.id) : null,
      folded: pendingHumanChecks(id, this.tickets.list(), gate.ticketId).map((x) => x.id),
      canValidate: !blocker,
      blocker,
      generating: this.generatingMilestoneSheet.has(id),
      autoCheck: gate.autoCheck ?? null,
      prefill,
    };
  }

  /** Bouton « Valider le jalon » (arbre, ticket) : valide le ticket de test du jalon. */
  async validateMilestone(id: string, note?: string) {
    const gate = this.milestones.get(id);
    if (gate?.status !== "test_humain" || !gate.ticketId) throw new Error(`Le jalon ${id} n'attend pas de validation (statut ${gate?.status ?? "a_venir"}).`);
    await this.action(gate.ticketId, "valider", note ?? `jalon ${id} validé`);
    return this.milestones.get(id);
  }

  /** Un jalon ne passe que sur une fiche complète, et sans travail en cours dans le jalon. */
  protected checkMilestoneValidation(t: Ticket) {
    const gate = t.milestone ? this.milestones.get(t.milestone) : undefined;
    if (!gate || gate.ticketId !== t.id) return;
    const ms = this.m.tickets.milestones.find((x) => x.id === gate.id)!;
    const open = this.tickets.list().filter((x) => x.milestone === ms.id && !NOT_WORK.includes(x.type) && !["termine", "abandonne", "brouillon"].includes(x.status));
    if (open.length) throw new Error(`Jalon ${ms.id} : ${open.length} ticket(s) encore en cours (${open.map((x) => x.id).join(", ")}). Valide quand ils sont livrés et couverts par la fiche.`);
    if (!gate.sheet) throw new Error(`Jalon ${ms.id} : la fiche de test n'est pas encore rédigée par le pilote.`);
    const { criteres, livres } = sheetItems(ms, this.tickets.list());
    const missing = uncovered([...criteres, ...livres], gate.sheet.scenarios);
    if (missing.length) throw new Error(`Jalon ${ms.id} : la fiche ne couvre pas encore ${missing.map((x) => x.id).join(", ")}.`);
  }

  /** Après la validation d'un jalon : le pilote planifie le suivant (une seule fois par jalon). */
  protected async askPlan(validated: string) {
    const order = this.m.tickets.milestones;
    const i = order.findIndex((x) => x.id === validated);
    const next = order[i + 1];
    if (!next) return this.event(null, "jalon", "ok", "dernier jalon validé : le plan est terminé");
    await this.tellPilot(
      `planifier:${next.id}`,
      `Le jalon ${validated} est validé par l'humain. Planifie maintenant le jalon ${next.id} (${next.title}) :\n` +
        `1. Relis sa section dans docs/conception/11-jalons.md, docs/architecture.md et les sections de conception concernées.\n` +
        `2. Lis les tickets existants de ${next.id} (lister_tickets jalon=${next.id}) : complète-les, ne crée pas de doublon.\n` +
        `3. Crée les tickets manquants, contrats d'abord, avec leurs dépendances. Termine par la liste des tickets prêts.`,
    );
  }

  /** Au premier démarrage : le pilote prend connaissance du projet et complète le jalon courant. */
  protected async kickoff() {
    if (this.cycle > 1) return this.cycleKickoff();
    const current = this.currentMilestone() ?? this.m.tickets.milestones[0]?.id;
    await this.tellPilot(
      "demarrage",
      `La conception est approuvée et l'architecture est fusionnée : la production commence. Jalon courant : ${current}.\n` +
        `1. Lis docs/conception/00-resume.md, docs/architecture.md, docs/plan.md (s'il existe) puis la section ${current} de docs/conception/11-jalons.md.\n` +
        `2. lister_tickets : des tickets existent peut-être déjà. Relis les « brouillon » et les « pret » du jalon ${current}.\n` +
        `3. Complète le jalon : crée seulement les tickets manquants (contrats d'abord), corrige les brouillons, passe « pret » ce qui est autonome.\n` +
        `Ne touche pas aux tickets déjà « pret » qui sont corrects. Termine par un résumé en 10 lignes maximum.`,
    );
  }

  /** Après l'architecture d'un cycle de suite : le pilote planifie le premier jalon à venir (une fois par cycle). */
  protected async cycleKickoff() {
    const locked = new Set(this.project.lockedMilestones ?? []);
    const next = this.m.tickets.milestones.find((x) => !locked.has(x.id) && this.milestones.get(x.id)?.status !== "valide");
    const intent = this.project.cycles?.find((c) => c.n === this.cycle)?.intent ?? "";
    await this.tellPilot(
      `demarrage:cycle${this.cycle}`,
      `Le projet continue : la conception du cycle ${this.cycle} est approuvée et l'architecture mise à jour est fusionnée.${intent ? ` Intention de l'humain : « ${intent} ».` : ""}\n` +
        `1. Lis docs/conception/00-resume.md (ce que ce cycle change), les sections modifiées, docs/architecture.md et docs/plan.md.\n` +
        `2. Finis d'abord ce qui reste des jalons en cours (ne les replanifie pas).\n` +
        (next ? `3. Planifie le jalon ${next.id} (${next.title}) : tickets manquants, contrats d'abord, avec dépendances ; ils démarreront quand les jalons précédents seront validés.\n` : "") +
        `Termine par un résumé en 10 lignes maximum.`,
    );
  }

  // ================================================================ un run

  async startRun(t: Ticket) {
    const attempt = t.attempts + 1;
    const id = `${t.id}#${attempt}`;
    const previous = this.runsOf(t.id).find((r) => r.status !== "running");
    const rm = this.m.models.roles.ouvrier;
    const r: Run = {
      id, ticketId: t.id, attempt, phase: "preparation", status: "running", startedAt: Date.now(), endedAt: null,
      phaseTimes: { preparation: Date.now() }, base: "", branch: `t/${t.id}`, worktree: this.git.worktreeDir(t.id),
      worker: { conversationId: null, model: rm.model, thinking: t.thinking ?? rm.thinking }, workerOutcome: null, gates: [],
      scope: null, reviews: [], captures: [], error: null, feedback: previous?.status === "ko" ? previous.feedback : null,
      tokens: { input: 0, output: 0 }, stopRequested: false,
    };
    this.tickets.update(t.id, { status: "en_cours", attempts: attempt, assignee: "ouvrier" }, "usine", `tentative ${attempt}/${this.m.factory.maxAttempts}`);
    await this.saveRun(r);
    this.event(t.id, "run", "info", `${t.id} lancé (tentative ${attempt}) : ${t.title}`);
    void this.drive(id);
  }

  async stop(ticketId: string) {
    const r = this.activeRunOf(ticketId);
    if (!r) return;
    r.stopRequested = true;
    await this.saveRun(r);
    for (const cid of [r.worker.conversationId, ...r.reviews.map((x) => x.conversationId)])
      if (cid) await (await this.conversation(cid)).abort(ctx).catch(() => {});
  }

  /** Fait avancer un run de phase en phase. Rejouable : chaque phase est idempotente. */
  protected async drive(runId: string) {
    return this.driving.drive<RunPhase, { phase: RunPhase; r: Run; t: Ticket }>(runId, async () => {
      const r = this.runs.get(runId)!;
      if (r.status !== "running" || this.closing) return;
      if (this.settings.paused) {
        if (!r.paused) { r.paused = true; await this.saveRun(r); }
        return;
      }
      const t = this.tickets.get(r.ticketId);
      if (r.stopRequested || !t) {
        await this.finish(r, "aborted", r.stopRequested ? "arrêté par l'humain" : "ticket supprimé");
        return;
      }
      return { phase: r.phase, r, t };
    }, {
      preparation: ({ r, t }) => this.phasePrepare(r, t),
      travail: ({ r, t }) => this.phaseWork(r, t),
      controles: ({ r, t }) => this.phaseGates(r, t),
      relecture: ({ r, t }) => this.phaseReview(r, t),
      integration: ({ r, t }) => this.phaseIntegrate(r, t),
    }, async e => {
      const r = this.runs.get(runId)!;
      const msg = e instanceof Error ? e.message : String(e);
      // À l'arrêt, le run reste « running » à sa phase : il reprendra au prochain démarrage.
      if (!this.closing) {
        this.event(r.ticketId, "run", "error", `erreur de la factory (${r.phase}) : ${msg}`);
        await this.factoryError(r, `Erreur de la factory pendant « ${r.phase} » : ${msg}`);
      }
    }, () => this.emitChanged());
  }

  protected async phasePrepare(r: Run, t: Ticket) {
    r.base ||= await this.git.head();
    // Première tentative : on repart de la base. Tentatives suivantes : on garde le travail déjà fait sur la branche.
    r.worktree = await this.git.prepareWorktree(t.id, r.base, r.attempt === 1 || !r.feedback);
    if (r.attempt > 1 && r.feedback) r.base = (await run(`git merge-base HEAD ${await this.git.branch()}`, { cwd: r.worktree })).out.trim() || r.base;
    await this.setPhase(r, "travail");
  }

  protected ticketForAgent(t: Ticket) {
    const body = t.body.replace(/\n## Journal\s*\n[\s\S]*$/, "").trim();
    return `# ${t.id} : ${t.title}\nType : ${t.type}${t.milestone ? ` · Jalon : ${t.milestone}` : ""}\n\n## Fichiers autorisés\n${t.files.map((f) => `- \`${f}\``).join("\n")}\n\n${body}`;
  }

  /** Skills de la spécialité et ceux qui correspondent aux fichiers ou au texte du ticket : les plus utiles en entier. */
  protected skillsBrief(t: Ticket): string {
    const base = this.m.agents.specialites[t.type]?.skills ?? [];
    const ids = this.kit.skills.forTicket(base, t.files, `${t.title}\n${t.body}`);
    if (!ids.length) return "";
    const full = ids.slice(0, 3);
    const rest = ids.slice(3);
    return (
      `\n## Skills pour ce ticket (vérifiés pour la pile de la factory : ils priment sur ta mémoire)\n${this.kit.skills.render(full)}\n` +
      (rest.length ? `\nÀ charger aussi avec l'outil skill si utile : ${rest.join(", ")}.\n` : "")
    );
  }

  /** Exécute une vérification avec cache par empreinte git du worktree : évite de relancer 3× check.sh sur des fichiers inchangés. */
  protected async runCachedCheck(cwd: string, cmd: string, timeoutMs: number, logFile?: string): Promise<RunResult & { cached?: boolean }> {
    const fp = await this.git.worktreeFingerprint(cwd).catch(() => "");
    const key = `${resolve(cwd)}::${cmd}`;
    const hit = fp ? this.checkCache.get(key) : undefined;
    if (hit && hit.fp === fp && hit.res.code === 0) {
      if (logFile) {
        mkdirSync(dirname(logFile), { recursive: true });
        writeFileSync(logFile, `$ ${cmd}  (résultat en cache, arbre inchangé)\n${hit.res.out}`);
      }
      return { ...hit.res, durationMs: 0, cached: true };
    }
    const res = await run(cmd, { cwd, timeoutMs, logFile });
    if (fp && res.code === 0) this.checkCache.set(key, { fp, res });
    else this.checkCache.delete(key);
    return res;
  }

  /** Vrai si le worktree de la conversation contient au moins un fichier modifié par rapport à la base du run. */
  protected async hasWorktreeChanges(cid: number, cwd: string): Promise<boolean> {
    const r = this.runOfConversation(cid);
    const base = r?.base || "HEAD";
    const changed = (await this.git.changedFiles(cwd, base)).filter((f) => !f.startsWith(".cache/") && !f.startsWith(".usine/"));
    return changed.length > 0;
  }

  protected async phaseWork(r: Run, t: Ticket) {
    if (!r.worker.conversationId)
      await this.newConversation({
        role: "ouvrier", title: `Ouvrier ${r.id}`, ticketId: t.id, cwd: r.worktree, thinking: t.thinking, spec: { type: t.type, ticketId: t.id },
        attach: (cid) => (r.worker.conversationId = cid),
      });
    await this.saveRun(r);
    const brief =
      `Tentative ${r.attempt}/${this.m.factory.maxAttempts}. Ton dossier de travail est le worktree ${r.worktree} (chemins relatifs à ce dossier).\n` +
      (r.feedback
        ? `\n## Retour de la tentative précédente — corrige SEULEMENT ceci\nLa branche contient déjà le travail précédent : ne repars pas de zéro.\n${r.feedback}\n`
        : "") +
      `\n${this.ticketForAgent(t)}\n${this.skillsBrief(t)}\nTu as terminé quand run_check passe. Termine par l'outil rapport.`;
    const n = r.resumes ?? 0;
    this.event(t.id, "ouvrier", "info", n ? `ouvrier : reprise (conversation ${r.worker.conversationId})` : `ouvrier au travail (conversation ${r.worker.conversationId})`);
    r.workerOutcome = n
      ? await this.ask(
          r.worker.conversationId!,
          "Ton tour précédent a été interrompu. Tes fichiers sont intacts. Reprends exactement où tu en étais, puis termine comme prévu (run_check, puis rapport).",
          `run:${r.id}:travail:reprise${n}`,
          this.m.factory.workerTimeoutMin * 60_000,
        )
      : await this.ask(r.worker.conversationId!, brief, `run:${r.id}:travail`, this.m.factory.workerTimeoutMin * 60_000);
    // Panne du moteur du modèle (RAM critique, GPU perdu, crash) : l'ouvrier n'a rien pu faire, ce n'est pas sa faute.
    // On attend que le moteur revienne puis on redemande dans la même conversation, sans consommer de tentative.
    while (!r.stopRequested && !this.settings.paused && r.workerOutcome?.startsWith("unanswered") && (r.engineRetries ?? 0) < MAX_ENGINE_RETRIES) {
      const k = (r.engineRetries ?? 0) + 1;
      r.engineRetries = k;
      await this.saveRun(r);
      const waitS = Math.min(60 * k, 300);
      this.event(t.id, "ouvrier", "warn", `moteur du modèle en panne (${r.workerOutcome}) : nouvel essai ${k}/${MAX_ENGINE_RETRIES} dans ${waitS} s, sans compter de tentative`);
      for (let i = 0; i < waitS && !r.stopRequested && !this.settings.paused; i++) await new Promise((res) => setTimeout(res, 1000));
      if (r.stopRequested || this.settings.paused) break;
      r.workerOutcome = await this.ask(
        r.worker.conversationId!,
        "Le moteur du modèle était tombé : ton tour a été interrompu avant d'aboutir. Tes fichiers sont intacts. Reprends le travail du ticket, puis termine (run_check, puis rapport).",
        `run:${r.id}:travail:moteur${k}`,
        this.m.factory.workerTimeoutMin * 60_000,
      );
    }
    if (r.stopRequested) return;
    if (r.workerOutcome?.startsWith("unanswered") && !this.settings.paused)
      return this.factoryError(r, `Le moteur du modèle n'a pas répondu après ${MAX_ENGINE_RETRIES} relances (${r.workerOutcome}) — vérifie la RAM/le GPU, puis « Relancer ».`);
    if (this.settings.paused && r.workerOutcome?.startsWith("unanswered")) {
      // Interrompu par la pause : on reste en phase « travail », la reprise continuera la même conversation.
      r.resumes = Math.max(r.resumes ?? 0, n + 1);
      await this.saveRun(r);
      return;
    }
    await this.git.commitWork(r.worktree, `${t.id} : travail de l'ouvrier, tentative ${r.attempt} (non relu)`);
    const report = this.reports.get(r.worker.conversationId!);
    if (r.workerOutcome === "timeout") {
      this.event(t.id, "ouvrier", "warn", `délai de ${this.m.factory.workerTimeoutMin} min dépassé`);
    } else if (report?.bloque) {
      return this.escalateBlocked(r, t, report.bloque);
    }
    await this.setPhase(r, "controles");
  }

  protected async phaseGates(r: Run, t: Ticket) {
    this.tickets.update(t.id, { status: "verification" }, "usine");
    const changed = (await this.git.changedFiles(r.worktree, r.base)).filter((f) => !f.startsWith(".cache/") && !f.startsWith(".usine/"));
    const allowed = [...t.files];
    const outOfScope = this.git.outOfScope(changed, allowed, t.type);
    r.scope = { changed, outOfScope };
    r.gates = [];
    if (changed.length === 0) return this.fail(r, "Aucun fichier modifié.", "Ta tentative précédente n'a modifié aucun fichier. Implémente le ticket.");
    if (outOfScope.length)
      return this.fail(
        r,
        `Hors périmètre : ${outOfScope.join(", ")}`,
        `Fichiers modifiés hors de « Fichiers autorisés » (annule ces changements, ils sont interdits) :\n${outOfScope.map((f) => `- ${f}`).join("\n")}`,
      );
    const logDir = join(this.m.factory.data, "logs", r.id.replace("#", "-"));
    for (const g of this.m.gates) {
      if (g.when === "captures" && t.captures.length === 0) continue;
      const shotsDir = g.produces ? resolve(r.worktree, fill(g.produces, { ticket: t.id })) : null;
      const cmd = fill(g.run, { captures: t.captures.map((c) => "'" + c.replaceAll("'", "'\\''") + "'").join(" "), ticket: t.id, out: JSON.stringify(shotsDir ?? "") });
      const logPath = join(logDir, `${g.id}.log`);
      this.event(t.id, "controle", "info", `contrôle ${g.id}…`);
      const res: RunResult & { cached?: boolean } = g.id === "check"
        ? await this.runCachedCheck(r.worktree, cmd, g.timeout_s * 1000, logPath)
        : await run(cmd, { cwd: r.worktree, timeoutMs: g.timeout_s * 1000, logFile: logPath });
      r.gates.push({ name: g.id, ok: res.code === 0, durationMs: res.durationMs, excerpt: tail(res.out, 40), logPath });
      if (shotsDir && existsSync(shotsDir)) r.captures = readdirSync(shotsDir).filter((f) => /\.(png|mp4|webm)$/i.test(f)).map((f) => join(shotsDir, f));
      await this.saveRun(r);
      if (res.code !== 0)
        return this.fail(
          r,
          `Contrôle « ${g.label} » en échec${res.timedOut ? " (délai dépassé)" : ""}.`,
          `Le contrôle « ${g.label} » (${g.run}) échoue${res.timedOut ? " : délai dépassé, cherche une boucle infinie" : ""}. Sortie :\n\`\`\`\n${tail(res.out, 50)}\n\`\`\``,
        );
      this.event(t.id, "controle", "ok", `contrôle ${g.id} OK (${minutes(res.durationMs)})${res.cached ? " [cache]" : ""}`);
    }
    await this.setPhase(r, "relecture");
  }

  protected reviewersFor(t: Ticket, diff = ""): ReviewerDef[] {
    return this.m.agents.relecteurs.filter((rv) => {
      if (rv.when === "captures" && t.captures.length === 0) return false;
      const typeOk = !rv.types || rv.types.includes(t.type) || (rv.id === "tests" && t.type === "integration" && rv.types.includes("code"));
      if (!typeOk) return false;
      if (rv.labels) {
        const hasLabel = rv.labels.some((l) => t.labels.includes(l));
        const autoPerf = rv.id === "perf" && this.performanceReview(t, diff);
        if (!hasLabel && !autoPerf) return false;
      }
      return true;
    });
  }

  protected async phaseReview(r: Run, t: Ticket) {
    this.tickets.update(t.id, { status: "revue" }, "usine");
    const diff = await this.git.diff(r.worktree, r.base);
    const reviewers = this.reviewersFor(t, diff);
    if (!reviewers.length) return this.setPhase(r, "integration");
    const report = r.worker.conversationId ? this.reports.get(r.worker.conversationId) : undefined;
    const material =
      `${this.ticketForAgent(t)}\n\n## Résultat des contrôles automatiques\n${r.gates.map((g) => `- ${g.name} : ${g.ok ? "OK" : "KO"}`).join("\n")}\n` +
      `\n## Rapport de l'ouvrier\n${report ? `${report.fait}\nHypothèses : ${report.hypotheses.join(" ; ") || "aucune"}\nIncertain : ${report.incertain.join(" ; ") || "rien"}` : "(pas de rapport)"}\n` +
      (r.captures.length ? `\n## Captures (ouvre-les avec read)\n${r.captures.map((c) => `- ${c}`).join("\n")}\n` : "") +
      `\n## Diff (base ${r.base.slice(0, 8)})\n\`\`\`diff\n${diff.length > 80_000 ? `${diff.slice(0, 80_000)}\n… (tronqué : lis les fichiers dans le worktree)` : diff}\n\`\`\`\n` +
      `\nLe worktree est ton dossier de travail (lecture seule). Termine par l'outil verdict.`;

    const wantsVideo = (rv: ReviewerDef) => rv.id === "visuel" || rv.tools.includes("view_capture") || rv.tools.includes(this.videoTool);
    const rvModel = this.m.models.roles.relecteur?.model ?? "";
    const rvSupportsVideo = modelSupportsVideo(rvModel, this.m.models.roles.relecteur.provider);
    const videoPartsCache = new Map<string, Awaited<ReturnType<typeof buildVideoToolParts>>>();
    const videoFiles = r.captures.filter((c) => /\.(mp4|webm)$/i.test(c) && existsSync(c));

    await Promise.all(
      reviewers.map(async (rv) => {
        let rr = r.reviews.find((x) => x.reviewer === rv.id);
        if (rr?.status === "done") return;
        if (!rr) {
          rr = { reviewer: rv.id, label: rv.label, conversationId: null, status: "running", verdict: null, points: [], summary: null };
          r.reviews.push(rr);
        }
        const res = rr;
        if (!res.conversationId)
          await this.newConversation({
            role: "relecteur", title: `${rv.label} ${r.id}`, ticketId: t.id, cwd: r.worktree, spec: { reviewer: rv, type: t.type },
            attach: (cid) => (res.conversationId = cid),
          });
        await this.saveRun(r);
        const timeout = this.m.factory.reviewerTimeoutMin * 60_000;
        let askInput: UserInput = material;
        if (wantsVideo(rv) && videoFiles.length) {
          const mediaParts: Exclude<UserInput, string> = [{ type: "text", text: material }];
          for (const vf of videoFiles.slice(0, 3)) {
            let partsForFile = videoPartsCache.get(vf);
            if (!partsForFile) {
              partsForFile = await buildVideoToolParts(vf, {
                label: `Vidéo du scénario : ${basename(vf)}`,
                supportsVideo: rvSupportsVideo,
              });
              videoPartsCache.set(vf, partsForFile);
            }
            for (const p of partsForFile) mediaParts.push(p);
          }
          askInput = mediaParts;
        }
        await this.ask(res.conversationId!, askInput, `run:${r.id}:relecture:${rv.id}`, timeout);
        if (res.status === "running" && this.settings.paused) {
          // Interrompue par la pause : cette relecture sera refaite à neuf à la reprise.
          r.reviews = r.reviews.filter((x) => x !== res);
          await this.saveRun(r);
          return;
        }
        if (res.status === "running" && !r.stopRequested)
          await this.ask(res.conversationId!, "Tu n'as pas appelé l'outil verdict. Appelle-le maintenant.", `run:${r.id}:relecture:${rv.id}:relance`, timeout);
        if (res.status === "running") {
          res.status = "failed";
          res.summary = "aucun verdict rendu";
        }
        await this.saveRun(r);
        this.event(t.id, "relecture", res.verdict === "correction" ? "warn" : res.status === "failed" ? "warn" : "ok", `${rv.label} : ${res.verdict ?? res.status}${res.summary ? ` — ${res.summary}` : ""}`);
      }),
    );
    if (r.stopRequested || this.settings.paused) return;
    const blocking = r.reviews.flatMap((x) =>
      x.points.filter((p) => !p.ok && (p.bloquant || this.m.agents.reviewPolicy === "unanime")).map((p) => ({ ...p, by: x.label })),
    );
    const failed = r.reviews.filter((x) => x.status === "failed");
    if (failed.length === r.reviews.length) return this.fail(r, "Aucun relecteur n'a rendu de verdict.", null, true);
    if (blocking.length)
      return this.fail(
        r,
        `Relecture : ${blocking.length} point(s) bloquant(s).`,
        blocking.map((p, i) => `- Défaut ${i + 1} (${p.by}) : ${p.texte}${p.fichier ? `\n  Où : ${p.fichier}` : ""}`).join("\n"),
      );
    // Réserves non bloquantes : on les remonte au pilote pour qu'il ajuste les tickets suivants ou crée un correctif.
    const nonBlocking = r.reviews.flatMap((x) =>
      x.points.filter((p) => !p.ok && !p.bloquant).map((p) => ({ ...p, by: x.label })),
    );
    if (nonBlocking.length) {
      const notes = nonBlocking.map((p) => `- (${p.by}) ${p.texte}${p.fichier ? ` [${p.fichier}]` : ""}`).join("\n");
      this.tickets.appendJournal(t.id, "usine", `réserves non bloquantes transmises au pilote (${nonBlocking.length})`);
      if (this.producing) {
        void this.tellPilot(
          `reserves:${r.id}`,
          `${t.id} « ${t.title} » est accepté, mais les relecteurs ont signalé ${nonBlocking.length} réserve(s) non bloquante(s) :\n${notes}\n` +
            `Si une réserve signale un désaccord avec d'autres modules ou une dette hors périmètre, mets à jour les tickets concernés ou crée un ticket correctif avant qu'elle ne provoque une régression.`,
        );
      }
    }
    await this.setPhase(r, "integration");
  }

  protected async phaseIntegrate(r: Run, t: Ticket) {
    if (!this.m.factory.autoMerge) {
      this.tickets.update(t.id, { status: "test_humain", assignee: "humain" }, "usine", "contrôles et relectures verts : fusion manuelle demandée");
      return this.finish(r, "ok", null, false);
    }
    await this.mainLock.lock(async () => {
      let dirty = await this.git.dirtyOutsideTickets();
      // Filet : un fichier fourni par l'humain resté hors git (ancienne version, copie à la main) est commité, pas bloquant.
      const assets = dirty.filter((f) => f.startsWith("assets_utilisateur/"));
      if (assets.length) {
        await this.git.commitPaths(assets, `assets : ${assets.length} fichier(s) fourni(s) par l'humain`);
        this.event(t.id, "assets", "info", `commités avant la fusion : ${assets.join(", ")}`);
        dirty = await this.git.dirtyOutsideTickets();
      }
      if (dirty.length) throw new Error(`la branche principale a des changements non commités (${dirty.slice(0, 5).join(", ")}) : commite-les ou annule-les, puis relance le ticket`);
      const before = await this.git.head(r.worktree);
      const merge = await this.git.mergeMainInto(r.worktree);
      if (!merge.ok) return void (await this.fail(r, `Conflit avec la branche principale : ${merge.conflict}`, `Conflit de fusion avec la branche principale sur : ${merge.conflict}. Reprends ces fichiers à partir de leur version actuelle.`, false, true));
      const mainMoved = (await this.git.head(r.worktree)) !== before;
      if (mainMoved) {
        const check = this.m.gates.find((g) => g.id === "check");
        if (check) {
          const res = await this.runCachedCheck(r.worktree, check.run, check.timeout_s * 1000, join(this.m.factory.data, "logs", r.id.replace("#", "-"), "check-apres-fusion.log"));
          r.gates.push({ name: "check après fusion", ok: res.code === 0, durationMs: res.durationMs, excerpt: tail(res.out, 40), logPath: "" });
          if (res.code !== 0) return void (await this.fail(r, "La vérification échoue une fois la branche principale fusionnée.", `Après fusion de la branche principale, la vérification échoue :\n\`\`\`\n${tail(res.out, 50)}\n\`\`\``));
        }
      }
      if (existsSync(join(r.worktree, "tools/smoke.sh")) && (mainMoved || ["integration", "correctif", "architecture"].includes(t.type))) {
        const sm = await this.runSmokeGate(r.worktree, t.id, join(this.m.factory.data, "logs", r.id.replace("#", "-"), "smoke.log"));
        r.gates.push({ name: "smoke", ok: sm.ok, durationMs: 0, excerpt: tail(sm.out, 30), logPath: "" });
        if (!sm.ok) return void (await this.fail(r, "Le test smoke fonctionnel échoue.", `Le chargement du projet dans le navigateur (tools/smoke.sh) échoue :\n\`\`\`\n${tail(sm.out, 40)}\n\`\`\``));
      }
      this.tickets.update(t.id, { status: "termine", assignee: null }, "usine", `fusionné (${r.id})`);
      await this.git.commitTickets(`tickets : ${t.id} terminé`);
      await this.git.integrate(t.id, t.title);
      await this.git.removeWorktree(t.id, true);
      if (existsSync(join(this.m.root, "tools/smoke.sh"))) {
        const smMain = await this.runSmokeGate(this.m.root, t.id, join(this.m.factory.data, "logs", "smoke-main.log"));
        if (!smMain.ok) this.event(t.id, "smoke", "warn", `smoke sur main en avertissement après ${t.id}`);
        else if (smMain.metrics) this.recordPerfSample(t.id, smMain.metrics);
      }
      this.mergesSinceSnapshot++;
      if (this.m.factory.autoSnapshotEvery > 0 && this.mergesSinceSnapshot >= this.m.factory.autoSnapshotEvery) {
        this.mergesSinceSnapshot = 0;
        try {
          const snap = await this.git.createSnapshot(`Auto après ${t.id}`, `Snapshot automatique toutes les ${this.m.factory.autoSnapshotEvery} fusions`, true);
          this.event(t.id, "snapshot", "info", `snapshot automatique : ${snap.tag}`);
        } catch (e) {
          this.event(t.id, "snapshot", "warn", `snapshot automatique ignoré : ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      await this.finish(r, "ok", null);
      this.event(t.id, "fusion", "ok", `${t.id} fusionné en ${minutes(Date.now() - r.startedAt)} (tentative ${r.attempt})`);
    });
  }

  // ================================================================ issues

  protected async finish(r: Run, status: Run["status"], error: string | null, final = true) {
    r.status = status;
    r.error = error;
    r.endedAt = Date.now();
    r.phase = status === "ok" ? "fini" : "echec";
    r.tokens = await this.tokensOf(r);
    await this.saveRun(r);
    if (status === "aborted") {
      const t = this.tickets.get(r.ticketId);
      if (t && FACTORY_STATUSES.includes(t.status)) this.tickets.update(t.id, { status: "bloque", assignee: "humain" }, "usine", error ?? "arrêté");
      this.event(r.ticketId, "run", "warn", `${r.id} arrêté : ${error}`);
    }
    void final;
  }

  /**
   * Échec d'une tentative : retour d'information précis pour la suivante, ou blocage après le maximum.
   * `noCharge` : la faute n'est pas celle de l'ouvrier (relecteurs muets) — la tentative ne compte pas.
   */
  /**
   * Une erreur de la factory (git, disque, outil) n'est pas la faute de l'ouvrier : pas de tentative décomptée, et le ticket
   * passe « bloque » pour l'humain (le relancer après correction), sans boucler ni déranger le pilote.
   */
  /** L'ouvrier s'est déclaré bloqué : arrêt immédiat sans relancer à l'identique, escalade au pilote (ou humain). */
  protected async escalateBlocked(r: Run, t: Ticket, reason: string) {
    r.feedback = null;
    r.resumePhase = null;
    await this.finish(r, "ko", `L'ouvrier s'est déclaré bloqué : ${reason}`);
    const latest = this.tickets.get(t.id);
    if (!latest) return;
    const assignee = this.producing ? "pilote" : "humain";
    this.tickets.update(
      t.id,
      { status: "bloque", assignee, attempts: Math.max(0, latest.attempts - 1) },
      "usine",
      `bloqué par l'ouvrier : ${reason}`,
    );
    this.event(t.id, "run", "error", `${t.id} bloqué (escalade immédiate, pas de relance automatique) : ${reason}`);
    if (this.producing) {
      await this.tellPilot(
        `ouvrier-bloque:${r.id}`,
        `${t.id} « ${t.title} » s'est déclaré BLOQUÉ (non relancé à l'identique) :\n${reason}\n\n` +
          `Arbitre avant de le repasser « pret » : élargis « Fichiers autorisés » (ex. tests impactés via chercher_usages), ` +
          `résous la contradiction de contrat, ou crée un ticket prérequis / découpe le ticket.`,
      );
    }
  }

  protected async factoryError(r: Run, error: string) {
    const failedPhase = r.phase;
    r.feedback = null;
    r.resumePhase = failedPhase !== "fini" && failedPhase !== "echec" ? failedPhase : null;
    await this.finish(r, "ko", error);
    const t = this.tickets.get(r.ticketId);
    if (!t) return;
    this.tickets.update(t.id, { status: "bloque", assignee: "humain", attempts: Math.max(0, t.attempts - 1) }, "usine", `${error} — corrige puis « Relancer ».`);
  }

  protected async fail(r: Run, error: string, feedback: string | null, noCharge = false, keepWorktree = true) {
    r.feedback = feedback;
    r.resumePhase = null;
    await this.finish(r, "ko", error);
    const t = this.tickets.get(r.ticketId);
    if (!t) return;
    if (noCharge) this.tickets.update(t.id, { attempts: Math.max(0, t.attempts - 1) }, "usine");
    const attempts = this.tickets.require(t.id).attempts;
    if (attempts >= this.m.factory.maxAttempts && !this.producing) {
      this.tickets.update(t.id, { status: "bloque", assignee: "humain" }, "usine", `échec après ${attempts} tentatives : ${error} — corrige ou précise le ticket, puis « Relancer ».`);
      this.event(t.id, "run", "error", `${t.id} bloqué après ${attempts} tentatives : ${error}`);
    } else if (attempts >= this.m.factory.maxAttempts) {
      this.tickets.update(t.id, { status: "bloque", assignee: "pilote" }, "usine", `échec après ${attempts} tentatives : ${error}`);
      this.event(t.id, "run", "error", `${t.id} bloqué après ${attempts} tentatives : ${error}`);
      await this.tellPilot(
        `bloque:${t.id}:${attempts}`,
        `${t.id} « ${t.title} » a échoué ${attempts} fois. Dernière erreur : ${error}\n${feedback ? `Détail :\n${feedback}\n` : ""}` +
          `Replanifie : découpe-le en tickets plus petits (contrat d'abord, exemples chiffrés), ou précise le ticket et repasse-le « pret » ` +
          `(remets aussi ses tentatives à zéro en le recréant si nécessaire), ou demander_humain si c'est un problème de design.`,
      );
    } else {
      this.tickets.update(t.id, { status: "pret" }, "usine", `tentative ${attempts} en échec : ${error}`);
      this.event(t.id, "run", "warn", `${r.id} en échec : ${error}`);
    }
    void keepWorktree;
  }

  protected async recordReport(cid: number, report: WorkerReport) {
    this.reports.set(cid, report);
    const r = this.runOfConversation(cid);
    if (!r) return this.childReport(cid, report);
    const dir = join(this.m.factory.data, "reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${r.id.replace("#", "-")}.md`),
      `# Rapport ${r.id}\n\n${report.fait}\n\n## Hypothèses\n${report.hypotheses.map((h) => `- ${h}`).join("\n") || "- aucune"}\n\n## Incertain\n${report.incertain.map((h) => `- ${h}`).join("\n") || "- rien"}\n${report.bloque ? `\n## Bloqué\n${report.bloque}\n` : ""}`,
    );
    this.tickets.appendJournal(r.ticketId, "ouvrier", `rapport : ${report.fait}`);
    this.event(r.ticketId, "ouvrier", report.bloque ? "warn" : "info", `rapport de l'ouvrier${report.bloque ? " (bloqué)" : ""}`);
  }

  protected async recordVerdict(cid: number, v: Verdict) {
    const r = this.runOfConversation(cid);
    const rr = r?.reviews.find((x) => x.conversationId === cid);
    if (r && rr) {
      Object.assign(rr, { status: "done", verdict: v.verdict, points: v.points, summary: v.resume } satisfies Partial<ReviewResult>);
      await this.saveRun(r);
      return;
    }
    await this.childVerdict(cid, v);
  }

  /** Somme des jetons des conversations d'un run. */
  async tokensOf(r: Run) {
    const total = { input: 0, output: 0 };
    for (const cid of [r.worker.conversationId, ...r.reviews.map((x) => x.conversationId)]) {
      if (!cid) continue;
      const u = await this.usage(cid);
      total.input += u.input;
      total.output += u.output;
    }
    return total;
  }

  async usage(cid: number): Promise<{ input: number; output: number }> {
    try {
      const w = await (await this.conversation(cid)).watch(ctx, { min: 1, max: 2 });
      try {
        return sumUsage((w.value.docs as Record<string, unknown>)["pi.usage"]);
      } finally {
        await w.stop();
      }
    } catch {
      return { input: 0, output: 0 };
    }
  }

  protected canResumeRun(t: Ticket, r: Run): boolean {
    if (t.status !== "bloque" || r.status !== "ko") return false;
    if (!r.resumePhase || r.resumePhase === "preparation" || r.resumePhase === "fini" || r.resumePhase === "echec") return false;
    const wtRoot = resolve(this.m.factory.worktrees) + "/";
    return !!r.worktree && resolve(r.worktree).startsWith(wtRoot) && existsSync(r.worktree);
  }

  /** Reprend un run interrompu par une erreur de la factory à la phase exacte où il a échoué, sans refaire le travail déjà validé. */
  protected async resumeRun(t: Ticket, r: Run, note: string | null) {
    const phase = r.resumePhase!;
    r.resumePhase = null;
    r.status = "running";
    r.phase = phase;
    r.endedAt = null;
    r.error = null;
    r.stopRequested = false;
    r.paused = false;
    r.phaseTimes[phase] = Date.now();
    if (phase === "travail") {
      r.engineRetries = 0;
      r.workerOutcome = null;
      if (r.worker.conversationId) r.resumes = (r.resumes ?? 0) + 1;
    } else if (phase === "relecture") {
      r.reviews = r.reviews.filter((x) => x.status === "done");
    }
    const status = phase === "travail" ? "en_cours" : phase === "controles" ? "verification" : "revue";
    this.tickets.update(
      t.id,
      { status, assignee: "ouvrier", attempts: Math.max(t.attempts, r.attempt) },
      "humain",
      note ?? `repris à l'étape « ${phase} »`,
    );
    await this.saveRun(r);
    this.event(t.id, "run", "info", `${r.id} repris à l'étape « ${phase} »`);
    void this.drive(r.id);
  }

  // ================================================================ snapshots & rollback

  async listSnapshots(): Promise<{ head: string; branch: string; dirty: string[]; snapshots: SnapshotInfo[] }> {
    const [head, branch, dirty, snapshots] = await Promise.all([
      this.git.head(),
      this.git.branch(),
      this.git.dirtyOutsideTickets(),
      this.git.listSnapshots(),
    ]);
    return { head, branch, dirty, snapshots };
  }

  /** Crée un snapshot (tag git annoté snap/*) de l'état courant du projet et des tickets. */
  async createSnapshot(name: string, note = ""): Promise<SnapshotInfo> {
    const label = name.trim();
    if (!label) throw new Error("Nom du snapshot obligatoire.");
    return this.mainLock.lock(async () => {
      let dirty = await this.git.dirtyOutsideTickets();
      const assets = dirty.filter((f) => f.startsWith("assets_utilisateur/"));
      if (assets.length) {
        await this.git.commitPaths(assets, `assets : ${assets.length} fichier(s) fourni(s) par l'humain`);
        dirty = await this.git.dirtyOutsideTickets();
      }
      if (dirty.length)
        throw new Error(`La branche principale a des changements non commités (${dirty.slice(0, 5).join(", ")}) : commite-les ou annule-les avant de créer un snapshot.`);
      await this.git.commitTickets(`tickets : snapshot « ${label} »`);
      const snap = await this.git.createSnapshot(label, note);
      this.event(null, "snapshot", "ok", `snapshot créé : ${snap.name} (${snap.tag})`);
      this.emitChanged();
      return snap;
    });
  }

  /**
   * Revient sur un snapshot (tag git snap/*) : code du projet, docs et tickets/.
   * Met la factory en pause, arrête les runs en cours, crée une sauvegarde automatique avant de reculer,
   * réinitialise la branche principale, recharge les tickets et resynchronise les jalons.
   */
  async rollbackSnapshot(tag: string): Promise<{ rolledBackTo: SnapshotInfo; backup: SnapshotInfo | null; tickets: number }> {
    return this.mainLock.lock(async () => {
      const existing = await this.git.listSnapshots();
      const target = existing.find((s) => s.tag === tag);
      if (!target) throw new Error(`Snapshot introuvable : ${tag}`);
      let dirty = await this.git.dirtyOutsideTickets();
      const assets = dirty.filter((f) => f.startsWith("assets_utilisateur/"));
      if (assets.length) {
        await this.git.commitPaths(assets, `assets : ${assets.length} fichier(s) fourni(s) par l'humain`);
        dirty = await this.git.dirtyOutsideTickets();
      }
      if (dirty.length)
        throw new Error(`Changements non commités hors tickets (${dirty.slice(0, 5).join(", ")}) : commite-les ou annule-les avant le rollback.`);

      if (!this.settings.paused) {
        this.settings.paused = true;
        await this.saveSettings();
      }
      const active = this.allRuns().filter((r) => r.status === "running");
      for (const r of active) {
        await this.stop(r.ticketId);
        if (!this.driving.has(r.id)) await this.finish(r, "aborted", `arrêté par rollback vers ${tag}`);
      }
      // Laisse brièvement les boucles drive() en cours enregistrer leur arrêt.
      for (let i = 0; i < 20 && active.some((r) => this.driving.has(r.id)); i++) await sleep(100);

      await this.git.commitTickets(`tickets : avant rollback vers ${tag}`);
      let backup: SnapshotInfo | null = null;
      const before = await this.git.listSnapshots();
      if (!before.some((s) => s.isCurrent))
        backup = await this.git.createSnapshot(`Avant rollback vers ${target.name}`, `Sauvegarde automatique avant retour sur ${tag}`, true);

      await this.git.clearTicketWorktrees();
      await this.git.rollbackToSnapshot(tag);
      this.tickets.reload();

      // Aucun run n'est actif après un rollback : les tickets figés « dans la factory » au moment du snapshot repassent « pret ».
      for (const t of this.tickets.list())
        if (FACTORY_STATUSES.includes(t.status)) this.tickets.update(t.id, { status: "pret", assignee: null }, "usine", `rollback vers ${tag}`);

      // Resynchronise les jalons durables avec les tickets revenus du snapshot.
      for (const ms of this.m.tickets.milestones) {
        const gate = this.milestones.get(ms.id);
        if (!gate) continue;
        const work = this.tickets.list().filter((t) => t.milestone === ms.id && !NOT_WORK.includes(t.type));
        const hasActive = work.some((t) => t.status !== "brouillon");
        const t = gate.ticketId ? this.tickets.get(gate.ticketId) : undefined;
        if (!t) await this.saveMilestone({ id: ms.id, status: hasActive ? "en_cours" : "a_venir", ticketId: null });
        else if (t.status === "termine") { if (gate.status !== "valide") await this.saveMilestone({ ...gate, status: "valide" }); }
        else if (t.status === "test_humain") { if (gate.status !== "test_humain") await this.saveMilestone({ ...gate, status: "test_humain" }); }
        else await this.saveMilestone({ id: ms.id, status: hasActive ? "en_cours" : "a_venir", ticketId: null });
      }

      this.event(null, "snapshot", "warn", `rollback vers « ${target.name} » (${tag}) — usine mise en pause`);
      this.emitChanged();
      return { rolledBackTo: target, backup, tickets: this.tickets.list().length };
    });
  }

  async deleteSnapshot(tag: string) {
    await this.mainLock.lock(async () => {
      await this.git.deleteSnapshot(tag);
      this.event(null, "snapshot", "info", `snapshot supprimé : ${tag}`);
      this.emitChanged();
    });
  }

  // ================================================================ actions humaines

  async action(ticketId: string, action: string, note: string | null, media: string[] = []) {
    const t = this.tickets.require(ticketId);
    switch (action) {
      case "arreter":
        if (!this.activeRunOf(t.id)) {
          if (isExternalAssignee(t.assignee) && t.status === "en_cours") {
            this.tickets.update(t.id, { status: "bloque", assignee: "humain" }, "humain", note ?? "prise en charge externe arrêtée");
            return;
          }
          throw new Error("Ce ticket n'est pas dans la factory.");
        }
        await this.stop(t.id);
        return;
      case "relancer": {
        if (this.activeRunOf(t.id)) throw new Error("Ce ticket est déjà dans la factory.");
        const last = this.runsOf(t.id)[0];
        if (last && this.canResumeRun(t, last)) {
          await this.resumeRun(t, last, note);
          return;
        }
        this.tickets.update(t.id, { status: "pret", attempts: 0, ...(isExternalAssignee(t.assignee) ? { assignee: "ouvrier" as TicketAssignee } : {}) }, "humain", note ?? "relancé");
        return;
      }
      case "pilote": {
        if (this.activeRunOf(t.id)) throw new Error("Ce ticket est déjà dans la factory.");
        if (!this.producing) throw new Error("Le pilote n'est actif qu'en phase de production.");
        this.tickets.update(
          t.id,
          { status: "bloque", assignee: "pilote" },
          "humain",
          note ? `remonté au pilote : ${note}` : "remonté au pilote",
        );
        const last = this.runsOf(t.id)[0];
        const fb = last?.feedback ? last.feedback.slice(0, 2500) : "";
        await this.tellPilot(
          `escalade-humain:${t.id}:${Date.now()}`,
          `L'humain te remonte le ticket ${t.id} « ${t.title} » (type ${t.type}, statut bloque).\n` +
            (note ? `Consigne de l'humain : « ${note} »\n` : "") +
            `Fichiers autorisés actuels : ${t.files.length ? t.files.join(", ") : "(aucun)"}\n` +
            (last ? `Dernier run (${last.id} · ${last.status} en phase ${last.phase}) : ${last.error ?? "échec"}\n` : "") +
            (fb ? `Détail du dernier échec :\n${fb}\n` : "") +
            `\nAction attendue :\n` +
            `1. Lis ${t.id} (lire_ticket) et vérifie les fichiers/tests impactés (chercher_usages / read).\n` +
            `2. Diagnostique la cause racine du blocage.\n` +
            `3. Corrige le périmètre (« Fichiers autorisés ») ou la contradiction de contrat puis repasse ${t.id} en « pret », OU découpe-le en sous-tickets prérequis plus petits (contrats d'abord), OU appelle demander_humain s'il s'agit d'un choix de design.`,
        );
        this.event(t.id, "pilote", "info", `${t.id} remonté au pilote par l'humain${note ? ` : ${note}` : ""}`);
        return;
      }
      case "abandonner":
        if (this.activeRunOf(t.id)) await this.stop(t.id);
        this.tickets.update(t.id, { status: "abandonne" }, "humain", note ?? undefined);
        await this.git.removeWorktree(t.id, false);
        return;
      case "valider":
        if (t.status !== "test_humain") throw new Error("Seul un ticket « test humain » se valide.");
        this.checkMilestoneValidation(t);
        this.tickets.update(t.id, { status: "termine", assignee: null }, "humain", note ?? "validé");
        await this.validateFolded(t);
        if (t.type !== "test_humain" && this.m.factory.autoMerge === false) {
          await this.mainLock.lock(async () => {
            await this.git.commitTickets(`tickets : ${t.id} validé`);
            await this.git.integrate(t.id, t.title);
            await this.git.removeWorktree(t.id, true);
          });
        }
        await this.checkMilestones();
        return;
      case "refuser":
        if (t.status !== "test_humain") throw new Error("Seul un ticket « test humain » se refuse.");
        if (!note) throw new Error("Dis ce qui ne va pas (note obligatoire).");
        const sheet = note.startsWith("Retour de la feuille de test");
        if (sheet) {
          // Le retour complet reste lisible dans le ticket (le journal n'en garde qu'une ligne).
          const stamp = new Date().toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
          const block = `## Retour humain du ${stamp}\n\n${note.split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;
          const body = /^## Journal\s*$/m.test(t.body) ? t.body.replace(/^## Journal\s*$/m, `${block}## Journal`) : `${t.body.trimEnd()}\n\n${block}`;
          this.tickets.update(t.id, { body }, "humain");
        }
        this.tickets.appendJournal(t.id, "humain", `refusé : ${note}`);
        const refMedia = this.collectMediaPaths(media, note);
        const refPrompt = sheet
          ? `L'humain a refusé ${t.id} « ${t.title} » avec sa feuille de test :\n\n${note}\n\n` +
              `Traite chaque entrée : un ticket correctif par défaut Dn (jalon ${t.milestone ?? "courant"}, critères chiffrés, test de régression ; lis les captures jointes avec read), ` +
              `un ticket par demande An (jalon ${t.milestone ?? "courant"}), un ticket brouillon par idée In. Ne touche pas aux points marqués OK. ` +
              `Puis commente ${t.id} (commenter_ticket) avec la correspondance « D1 → T-xxxx, … ». ${t.id} reste en test humain.`
          : `L'humain a refusé ${t.id} « ${t.title} » : « ${note} ».\nReformule son retour en critères chiffrés, puis crée les tickets correctifs (type correctif, jalon ${t.milestone ?? "courant"}). ` +
              `Ajoute leurs ids au journal de ${t.id} (commenter_ticket). ${t.id} reste en test humain.`;
        await this.tellPilot(
          `refus:${t.id}:${Date.now()}`,
          refMedia.length ? await this.withMedia(refPrompt, refMedia, { supportsVideo: this.conversationSupportsVideo(this.pilotId) }) : refPrompt,
        );
        return;
      default:
        throw new Error(`Action inconnue : ${action}`);
    }
  }

  async comment(ticketId: string, text: string, media: string[] = []) {
    const t = this.tickets.require(ticketId);
    const body = text.trim() || "(médias joints)";
    this.tickets.appendJournal(t.id, "humain", body);
    const paths = this.collectMediaPaths(media, text);
    const prompt = `Commentaire de l'humain sur ${t.id} « ${t.title} » (statut ${t.status}) : « ${body} ».\nAgis en conséquence (modifier le ticket s'il n'est pas dans la factory, créer un correctif, ou répondre par commenter_ticket).`;
    await this.tellPilot(
      `commentaire:${t.id}:${Date.now()}`,
      paths.length ? await this.withMedia(prompt, paths, { supportsVideo: this.conversationSupportsVideo(this.pilotId) }) : prompt,
    );
  }

  /** Message libre de l'humain ; ses images/vidéos (chemins du dépôt, sous assets_utilisateur/ ou .usine/pieces/) sont jointes au message. */
  async humanMessage(text: string, media: string[] = []) {
    const body = text || "(voir les médias joints)";
    const head = `Message de l'humain : ${body}`;
    await this.tellPilot(`humain:${Date.now()}`, media.length ? await this.withMedia(head, media, { supportsVideo: this.conversationSupportsVideo(this.pilotId) }) : head);
  }

  /**
   * Message de l'humain hors de l'interface (Telegram) : soumis au pilote, puis sa réponse est renvoyée.
   * Le requestId rend l'envoi idempotent (une mise à jour Telegram relue après un redémarrage n'est pas renvoyée).
   */
  async askPilot(text: string, images: string[], requestId: string, timeoutMs = 15 * 60_000): Promise<string> {
    if (!this.producing) throw new Error(`Le pilote ne travaille qu'en production (phase actuelle : ${this.phase}).`);
    const head = `Message de l'humain (Telegram, réponds-lui directement et brièvement) : ${text}`;
    const c = await this.conversation(this.pilotId);
    const content = images.length ? await this.withMedia(head, images, { supportsVideo: this.conversationSupportsVideo(this.pilotId) }) : head;
    const submission = await c.submit({ type: "input", content, requestId, whenBusy: "followUp" }, ctx);
    this.emitChanged();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs)));
    const settled = await Promise.race([submission.wait(ctx), timeout]);
    clearTimeout(timer);
    if (settled === "timeout") return "Le pilote n'a pas répondu à temps : sa réponse sera visible dans l'interface.";
    if (settled.status !== "done") return `Le pilote n'a pas pu répondre (${(settled as { reason?: string }).reason ?? "erreur du modèle"}).`;
    // Seulement ce qu'il a écrit après ce message-ci (jamais une réponse plus ancienne).
    const view = await readView(c, this.pilotId, this.agents.get(this.pilotId));
    const mine = view.messages.findLastIndex((m) => m.role === "user" && m.text.includes(head.slice(0, 200)));
    const last = mine < 0 ? undefined : view.messages.slice(mine + 1).reverse().find((m) => m.role === "assistant" && m.text.trim());
    return last?.text.trim() || "(le pilote a agi sans répondre par écrit : voir l'interface)";
  }

  protected isAllowedMediaPath(rel: string): { abs: string; kind: "image" | "video"; mime: string } | null {
    const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
    const abs = resolve(this.m.root, rel);
    const okDir = [join(this.m.root, "assets_utilisateur"), join(this.m.factory.data, "pieces")].some((d) => abs.startsWith(d + "/"));
    if (!okDir || !existsSync(abs)) return null;
    if (isVideoPath(abs)) return { abs, kind: "video", mime: "video/mp4" };
    const mime = MIME[extname(abs).toLowerCase()];
    return mime ? { abs, kind: "image", mime } : null;
  }

  /** Extrait les chemins de captures/vidéos explicitement joints ou cités dans une feuille de test (`[captures : p1, p2]`). */
  protected collectMediaPaths(explicit: string[] = [], noteOrText = ""): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (raw: string) => {
      const p = raw.trim();
      if (!p || seen.has(p) || !this.isAllowedMediaPath(p)) return;
      seen.add(p);
      out.push(p);
    };
    for (const p of explicit) push(p);
    for (const m of noteOrText.matchAll(/\[captures\s*:\s*([^\]]+)\]/gi)) {
      for (const item of m[1]!.split(",")) push(item);
    }
    return out.slice(0, 8);
  }

  /** Message avec images et/ou vidéos jointes (envoyées par l'humain : assets_utilisateur/ ou pièces jointes), pour un agent qui voit. */
  protected async withMedia(head: string, media: string[], opts: { supportsVideo?: boolean } = {}): Promise<UserInput> {
    const parts: UserInput = [{ type: "text", text: head }];
    for (const rel of media.slice(0, 8)) {
      const info = this.isAllowedMediaPath(rel);
      if (!info) throw new Error(`Média refusé : ${rel}`);
      if (info.kind === "video") {
        if (statSync(info.abs).size > 100 * 1024 * 1024) throw new Error(`Vidéo trop lourde (100 Mo max) : ${rel}`);
        const vParts = await buildVideoToolParts(info.abs, {
          label: `Vidéo jointe (${rel})`,
          supportsVideo: !!opts.supportsVideo,
        });
        for (const p of vParts) parts.push(p);
        continue;
      }
      if (statSync(info.abs).size > 15 * 1024 * 1024) throw new Error(`Image trop lourde (15 Mo max) : ${rel}`);
      parts.push({ type: "image", data: readFileSync(info.abs).toString("base64"), mimeType: info.mime });
    }
    return parts;
  }

  // ================================================================ assistance IA externe (pi.dev, Gemini, Claude Code…)

  /** État synthétique de la factory pour une IA externe qui intervient ponctuellement. */
  async assistContext() {
    const all = this.tickets.list();
    const runs = this.allRuns();
    const active = runs.filter((r) => r.status === "running");
    const branch = await this.git.branch().catch(() => "main");
    const head = await this.git.head().catch(() => "");
    const dirtyFiles = await this.git.dirtyOutsideTickets().catch(() => []);
    const blocked = all
      .filter((t) => t.status === "bloque")
      .map((t) => {
        const last = this.runsOf(t.id)[0];
        return {
          id: t.id, title: t.title, type: t.type, priority: t.priority, milestone: t.milestone,
          files: t.files, attempts: t.attempts, assignee: t.assignee,
          lastRun: last ? {
            id: last.id, phase: last.phase, status: last.status, error: last.error, feedback: last.feedback,
            gates: last.gates.map((g) => ({ name: g.name, ok: g.ok, excerpt: tail(g.excerpt, 15) })),
            reviews: last.reviews.map((rv) => ({ reviewer: rv.reviewer, verdict: rv.verdict, summary: rv.summary })),
          } : null,
        };
      });
    const external = all
      .filter((t) => isExternalAssignee(t.assignee) && !["termine", "abandonne"].includes(t.status))
      .map((t) => {
        const wt = this.git.worktreeDir(t.id);
        return { id: t.id, title: t.title, status: t.status, type: t.type, milestone: t.milestone, assignee: t.assignee, files: t.files, worktree: existsSync(wt) ? wt : null };
      });
    const inProgress = active.map((r) => ({
      ticketId: r.ticketId, runId: r.id, phase: r.phase, files: this.tickets.get(r.ticketId)?.files ?? [],
    }));
    const recentFailures = runs
      .filter((r) => r.status === "ko")
      .slice(0, 6)
      .map((r) => ({ runId: r.id, ticketId: r.ticketId, phase: r.phase, error: r.error, endedAt: r.endedAt }));
    const perfFile = join(this.m.factory.data, "perf.json");
    let perf: unknown[] = [];
    if (existsSync(perfFile)) {
      try { const arr = JSON.parse(readFileSync(perfFile, "utf8")) as unknown[]; perf = arr.slice(-5); } catch {}
    }
    return {
      project: { slug: basename(this.m.root), name: this.m.project.name, description: this.m.project.description, dir: this.m.root, phase: this.phase, branch, head, dirtyFiles },
      factory: { paused: this.paused, parallel: this.parallel, activeRuns: active.length, modelOk: this.model.ok },
      currentMilestone: this.currentMilestone(),
      blocked,
      external,
      inProgress,
      readyCount: all.filter((t) => t.status === "pret" && !NOT_WORK.includes(t.type) && !isExternalAssignee(t.assignee)).length,
      recentFailures,
      recentEvents: this.timeline.slice(-20),
      perf,
      types: this.m.tickets.types.map((t) => t.id),
      reserved: this.m.workspace.reserved,
      reservedOverrideTypes: this.m.workspace.reservedOverrideTypes,
    };
  }

  /** Détail complet d'un ticket pour diagnostic par une IA externe (worktree, runs, dernier diff). */
  async assistTicket(id: string) {
    const t = this.tickets.require(id);
    const runs = this.runsOf(t.id);
    const wt = this.git.worktreeDir(t.id);
    const hasWt = existsSync(wt);
    let lastDiff = "";
    if (hasWt) {
      try { lastDiff = (await this.git.diff(wt, await this.git.head())).slice(0, 20_000); } catch {}
    } else if (runs[0]?.base) {
      try { lastDiff = (await this.git.branchDiff(runs[0].branch, runs[0].base)).slice(0, 20_000); } catch {}
    }
    return {
      ticket: t,
      blockedBy: this.tickets.blockedBy(t),
      worktree: hasWt ? wt : null,
      branch: `t/${t.id}`,
      runs,
      lastDiff,
      history: this.timeline.filter((e) => e.ticketId === t.id),
    };
  }

  /**
   * Crée un ticket d'assistance depuis une IA externe, assigné au choix à :
   * - `self` : l'IA externe elle-même (`externe:<agent>`, statut `en_cours` + worktree isolé prêt) ;
   * - `worker` : les ouvriers de la factory (statut `pret`, validé par `readinessProblems`, planifié aussitôt) ;
   * - `draft` : le pilote (statut `brouillon` pour découpage/complément).
   */
  async assistCreateTicket(input: {
    title: string;
    type?: string;
    priority?: 1 | 2 | 3;
    milestone?: string | null;
    labels?: string[];
    depends?: string[];
    files?: string[];
    captures?: string[];
    thinking?: "low" | "medium" | "high" | null;
    body?: string;
    contexte?: string;
    contrats?: string;
    comportement?: string[];
    contraintes?: string[];
    criteres?: string[];
    tests?: string[];
    pieces_jointes?: string[];
    assignTo?: "self" | "worker" | "draft";
    agent?: string;
    prepareWorktree?: boolean;
  }) {
    const title = input.title?.trim();
    if (!title) throw new Error("title obligatoire");
    const assignTo = input.assignTo ?? "worker";
    if (!["self", "worker", "draft"].includes(assignTo)) throw new Error(`assignTo invalide : ${assignTo} (attendu self | worker | draft)`);

    const hasStructured = !!(input.contexte || input.contrats || input.comportement?.length || input.contraintes?.length || input.criteres?.length || input.tests?.length);
    const bodyText = input.body?.trim()
      ? input.body
      : hasStructured
        ? renderBody({
            contexte: input.contexte ?? "",
            contrats: input.contrats ?? "",
            comportement: input.comportement ?? [],
            contraintes: input.contraintes ?? ["JavaScript ES2023 + JSDoc typé, aucune valeur magique (tout vient de Cfg), 300 lignes max par fichier."],
            criteres: input.criteres ?? ["tools/check.sh passe"],
            tests: input.tests ?? [],
            pieces_jointes: input.pieces_jointes ?? [],
          })
        : undefined;

    const extWho = normalizeExternalAssignee(input.agent);
    const labels = [...new Set([...(input.labels ?? []), "assist-ia"])];
    const type = input.type ?? "correctif";
    const priority = ([1, 2, 3].includes(Number(input.priority)) ? Number(input.priority) : 2) as 1 | 2 | 3;
    const milestone = input.milestone ?? (assignTo === "draft" ? null : this.currentMilestone());
    const depends = (input.depends ?? []).map((d) => d.toUpperCase());
    const files = input.files ?? [];
    const captures = input.captures ?? [];
    const thinking = input.thinking ?? null;

    if (assignTo === "worker") {
      const candidate: Ticket = {
        id: this.tickets.nextId(),
        title, status: "pret", type, priority, milestone, labels, depends, files,
        parent: null, thinking, captures, attempts: 0, assignee: "ouvrier",
        created: "", updated: "", body: bodyText ?? "", path: "",
      };
      const problems = this.readiness(candidate);
      if (problems.length) throw new Error(`Ticket refusé pour délégation à un ouvrier :\n- ${problems.join("\n- ")}`);
    }

    const status = assignTo === "self" ? "en_cours" : assignTo === "worker" ? "pret" : "brouillon";
    const assignee: TicketAssignee = assignTo === "self" ? extWho : assignTo === "worker" ? "ouvrier" : "pilote";
    const t = this.tickets.create(
      { title, status, type, priority, milestone, labels, depends, files, captures, thinking, assignee, body: bodyText },
      extWho,
    );

    let worktree: string | null = null;
    let base: string | null = null;
    if (assignTo === "self" && input.prepareWorktree !== false) {
      base = await this.git.head();
      worktree = await this.git.prepareWorktree(t.id, base, true);
    }
    this.event(t.id, "assist", "info", `${t.id} créé par ${extWho} → ${assignTo === "self" ? "pris en charge directement" : assignTo === "worker" ? "délégué à un ouvrier" : "envoyé au pilote"}`);
    if (assignTo === "worker") void this.tick();
    return { ticket: this.tickets.require(t.id), worktree, branch: worktree ? `t/${t.id}` : null, base };
  }

  /** Permet à une IA externe de prendre la main sur un ticket existant (bloqué, prêt, brouillon…). */
  async assistClaimTicket(
    id: string,
    opts: { agent?: string; prepareWorktree?: boolean; fresh?: boolean; stopWorker?: boolean; note?: string } = {},
  ) {
    const t = this.tickets.require(id);
    if (t.status === "termine" || t.status === "abandonne") throw new Error(`${t.id} est déjà ${t.status}.`);
    if (this.activeRunOf(t.id)) {
      if (!opts.stopWorker) throw new Error(`Un ouvrier travaille déjà sur ${t.id} (passe stopWorker: true pour l'arrêter).`);
      await this.stop(t.id);
    }
    const extWho = normalizeExternalAssignee(opts.agent);
    const updated = this.tickets.update(
      t.id,
      { status: "en_cours", assignee: extWho },
      extWho,
      opts.note ?? `pris en charge par ${extWho}`,
    );
    let worktree: string | null = null;
    let base: string | null = null;
    let changedFiles: string[] = [];
    if (opts.prepareWorktree !== false) {
      base = await this.git.head();
      worktree = await this.git.prepareWorktree(t.id, base, opts.fresh === true);
      changedFiles = await this.git.changedFiles(worktree, base).catch(() => []);
    }
    this.event(t.id, "assist", "info", `${t.id} pris en charge par ${extWho}`);
    return { ticket: updated, worktree, branch: worktree ? `t/${t.id}` : null, base, changedFiles };
  }

  /**
   * Clôture atomiquement un ticket résolu par une IA externe : vérifie `check.sh` et `smoke.sh`,
   * fusionne le worktree dans `main` (ou commite les changements directs), met à jour les jalons et prévient le pilote.
   */
  async assistCompleteTicket(
    id: string,
    opts: {
      agent?: string;
      summary?: string;
      mode?: "worktree" | "direct";
      skipCheck?: boolean;
      skipSmoke?: boolean;
      commitChanges?: boolean;
      allowEmpty?: boolean;
      notifyPilot?: boolean;
    } = {},
  ) {
    const t0 = this.tickets.require(id);
    if (this.activeRunOf(t0.id)) throw new Error(`Un run ouvrier est actif sur ${t0.id} : arrête-le avant de clôturer.`);
    const extWho = normalizeExternalAssignee(opts.agent);
    const wt = this.git.worktreeDir(t0.id);
    const mode = opts.mode ?? (existsSync(wt) ? "worktree" : "direct");

    const result = await this.mainLock.lock(async () => {
      const t = this.tickets.require(id);
      let checkOut: { ok: boolean; durationMs: number; excerpt: string } | null = null;
      let smokeOut: { ok: boolean; excerpt: string } | null = null;

      if (mode === "worktree") {
        if (!existsSync(wt)) throw new Error(`Worktree introuvable pour ${t.id} : ${wt}`);
        const dirty = await this.git.dirtyOutsideTickets();
        if (dirty.length) throw new Error(`La branche principale a des changements non commités (${dirty.slice(0, 5).join(", ")}) : commite-les ou annule-les d'abord.`);
        await this.git.commitWork(wt, `${t.id} : ${t.title}`);
        const base = await this.git.head();
        const changed = await this.git.changedFiles(wt, base);
        if (!changed.length && !opts.allowEmpty) throw new Error(`Aucune modification dans ${wt} par rapport à ${base.slice(0, 7)}.`);

        const merge = await this.git.mergeMainInto(wt);
        if (!merge.ok) throw new Error(`Conflit de fusion avec main sur : ${merge.conflict}`);

        if (!opts.skipCheck) {
          const check = this.m.gates.find((g) => g.id === "check");
          if (check) {
            const res = await this.runCachedCheck(wt, check.run, check.timeout_s * 1000, join(this.m.factory.data, "logs", `assist-${t.id}`, "check.log"));
            checkOut = { ok: res.code === 0, durationMs: res.durationMs, excerpt: tail(res.out, 30) };
            if (res.code !== 0) throw new Error(`tools/check.sh a échoué dans ${wt} :\n${checkOut.excerpt}`);
          }
        }
        if (!opts.skipSmoke && existsSync(join(wt, "tools/smoke.sh"))) {
          const sm = await this.runSmokeGate(wt, t.id, join(this.m.factory.data, "logs", `assist-${t.id}`, "smoke.log"));
          smokeOut = { ok: sm.ok, excerpt: tail(sm.out, 25) };
          if (!sm.ok) throw new Error(`tools/smoke.sh a échoué dans ${wt} :\n${smokeOut.excerpt}`);
        }

        const doneTicket = this.tickets.update(
          t.id,
          { status: "termine", assignee: null },
          extWho,
          `résolu par ${extWho}${opts.summary ? ` : ${opts.summary}` : ""}`,
        );
        await this.git.commitTickets(`tickets : ${t.id} terminé (${extWho})`);
        await this.git.integrate(t.id, t.title);
        await this.git.removeWorktree(t.id, true);
        if (existsSync(join(this.m.root, "tools/smoke.sh"))) {
          const smMain = await this.runSmokeGate(this.m.root, t.id, join(this.m.factory.data, "logs", "smoke-main.log"));
          if (smMain.ok && smMain.metrics) this.recordPerfSample(t.id, smMain.metrics);
        }
        return { ticket: doneTicket, commit: await this.git.head(), check: checkOut, smoke: smokeOut };
      }

      // Mode direct : changements effectués directement sur la branche principale.
      if (!opts.skipCheck) {
        const check = this.m.gates.find((g) => g.id === "check");
        if (check) {
          const res = await this.runCachedCheck(this.m.root, check.run, check.timeout_s * 1000, join(this.m.factory.data, "logs", `assist-${t.id}`, "check.log"));
          checkOut = { ok: res.code === 0, durationMs: res.durationMs, excerpt: tail(res.out, 30) };
          if (res.code !== 0) throw new Error(`tools/check.sh a échoué :\n${checkOut.excerpt}`);
        }
      }
      if (!opts.skipSmoke && existsSync(join(this.m.root, "tools/smoke.sh"))) {
        const sm = await this.runSmokeGate(this.m.root, t.id, join(this.m.factory.data, "logs", `assist-${t.id}`, "smoke.log"));
        smokeOut = { ok: sm.ok, excerpt: tail(sm.out, 25) };
        if (!sm.ok) throw new Error(`tools/smoke.sh a échoué :\n${smokeOut.excerpt}`);
        if (sm.metrics) this.recordPerfSample(t.id, sm.metrics);
      }
      if (opts.commitChanges !== false) {
        const dirty = await this.git.dirtyOutsideTickets();
        if (dirty.length) await this.git.commitPaths(dirty, `${t.id} : ${t.title} (${extWho})`);
      }
      const doneTicket = this.tickets.update(
        t.id,
        { status: "termine", assignee: null },
        extWho,
        `résolu par ${extWho}${opts.summary ? ` : ${opts.summary}` : ""}`,
      );
      await this.git.commitTickets(`tickets : ${t.id} terminé (${extWho})`);
      return { ticket: doneTicket, commit: await this.git.head(), check: checkOut, smoke: smokeOut };
    });

    this.event(t0.id, "fusion", "ok", `${t0.id} terminé par ${extWho} (${mode})`);
    if (opts.notifyPilot !== false && this.producing) {
      void this.tellPilot(
        `externe:${t0.id}:${Date.now()}`,
        `Le ticket ${t0.id} « ${t0.title} » a été résolu et fusionné par une IA externe (${extWho}).` +
          (opts.summary ? ` Résumé : ${opts.summary}` : "") +
          `\nPrends-en compte l'état actuel si d'autres tickets dépendent de lui.`,
      );
    }
    await this.checkMilestones();
    void this.tick();
    return { ok: true, mode, ...result };
  }

  /** Rend un ticket pris par une IA externe à la factory (ouvrier, pilote ou bloqué). */
  async assistReleaseTicket(
    id: string,
    opts: { to?: "worker" | "draft" | "blocked"; reason?: string; removeWorktree?: boolean; agent?: string } = {},
  ) {
    const t = this.tickets.require(id);
    const to = opts.to ?? "worker";
    if (!["worker", "draft", "blocked"].includes(to)) throw new Error(`to invalide : ${to}`);
    const extWho = normalizeExternalAssignee(opts.agent);
    const status = to === "worker" ? "pret" : to === "draft" ? "brouillon" : "bloque";
    const assignee: TicketAssignee = to === "worker" ? "ouvrier" : to === "draft" ? "pilote" : "humain";
    const updated = this.tickets.update(
      t.id,
      { status, assignee, ...(to === "worker" ? { attempts: 0 } : {}) },
      extWho,
      `rendu à ${to}${opts.reason ? ` : ${opts.reason}` : ""}`,
    );
    if (opts.removeWorktree !== false && !this.activeRunOf(t.id)) {
      await this.git.removeWorktree(t.id, true).catch(() => {});
    }
    this.event(t.id, "assist", "info", `${t.id} rendu par ${extWho} → ${to}`);
    if (to === "worker") void this.tick();
    return { ticket: updated };
  }

  /** Ajoute une note datée au journal d'un ticket depuis une IA externe. */
  async assistCommentTicket(id: string, text: string, agent?: string, notifyPilot = false) {
    const t = this.tickets.require(id);
    const extWho = normalizeExternalAssignee(agent);
    this.tickets.appendJournal(t.id, extWho, text);
    if (notifyPilot && this.producing) {
      await this.tellPilot(
        `assist-note:${t.id}:${Date.now()}`,
        `Note d'assistance externe (${extWho}) sur ${t.id} « ${t.title} » : ${text}`,
      );
    }
    return { ticket: this.tickets.require(t.id) };
  }

  /** Guide Markdown générique prêt à copier pour toute IA externe (pi.dev, Gemini, Claude Code…). */
  assistGuide(baseUrl: string): string {
    return [
      `# Guide d'assistance IA externe — ${this.m.project.name}`,
      "",
      `- **URL de la factory** : \`${baseUrl}\``,
      `- **Dépôt du projet** : \`${this.m.root}\``,
      `- **Phase actuelle** : \`${this.phase}\` · **Jalon courant** : \`${this.currentMilestone() ?? "aucun"}\``,
      `- **Skills IA prêts à l'emploi** (dont \`factory-doctor\` pour le diagnostic en lecture seule) : \`usine-assist\` (assistance générale) et \`usine-debloquer\` (déblocage ciblé d'un ticket bloqué)`,
      `- **CLI prête à l'emploi** : \`tools/assist.sh\` (dans le dépôt du projet)`,
      "",
      "## Décider : prendre pour soi vs déléguer à un ouvrier",
      "- **Déléguer à l'ouvrier (`assignTo: \"worker\"`)** : bug localisé (1–4 fichiers), contrat clair, critère et test précis.",
      "- **Prendre pour soi (`assignTo: \"self\"` ou `claim`)** : échecs répétés (≥ 2 tentatives), bug transversal/physique/architecture, refonte multi-fichiers ou fichier réservé bloqué.",
      "- **Remonter au pilote** : `POST /api/tickets/:id/action` avec `{ \"action\": \"pilote\", \"note\": \"...\" }`.",
      "",
      "## Endpoints HTTP (`/api/assist/*`)",
      "- `GET  /api/assist/context` : état, tickets bloqués, échecs récents, tickets externes, perfs.",
      "- `GET  /api/assist/tickets/:id` : détail complet du ticket, runs, dernier diff.",
      "- `POST /api/assist/tickets` : créer un ticket (`assignTo: \"self\" | \"worker\" | \"draft\"`, `agent: \"claude-code\"`).",
      "- `POST /api/assist/tickets/:id/claim` : prendre en main un ticket existant et préparer son worktree.",
      "- `POST /api/assist/tickets/:id/complete` : vérifier (`check.sh` + `smoke.sh`), fusionner dans `main`, clôturer.",
      "- `POST /api/assist/tickets/:id/release` : rendre un ticket à un ouvrier, au pilote ou à l'humain.",
      "- `POST /api/assist/tickets/:id/comment` : journaliser une note sur un ticket.",
      "",
      "## Règles de sécurité",
      "1. Ne jamais modifier `.usine/usine.sqlite` ni fusionner manuellement dans `main` pendant que la factory tourne.",
      "2. Travailler dans le `worktree` renvoyé par `create` / `claim`, vérifier avec `tools/check.sh`, puis appeler `complete`.",
    ].join("\n") + "\n";
  }

  /** Attente active de la fin de tous les runs (utilisé par le test de bout en bout). */
  async idle(timeoutMs: number) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (!this.allRuns().some((r) => r.status === "running")) return true;
      await sleep(1000);
    }
    return false;
  }

  /** Captures disponibles sur disque (fichiers servables). */
  static listPngs(dir: string) {
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".png")).map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs })) : [];
  }
}

export { PROVIDER };
