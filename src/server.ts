import { DesignConflict, type DesignChange } from "./design.ts";
import type { Manifest } from "./config.ts";
import type { ProductionFactory } from "./production.ts";
import { TYPES } from "meta-factory/http";
import { mountProviderAuth } from "meta-factory/provider-auth";
// Serveur HTTP de la factory : implémente factory/API.md (JSON + SSE) et sert la web UI statique.
import { writeFileSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { Server } from "node:http";
import { extname, isAbsolute, relative, resolve } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { TelegramBridge } from "./telegram.ts";
import type { Hub } from "./hub.ts";
import type { Run } from "./state.ts";
import { FACTORY_STATUSES, isExternalAssignee, STATUSES, type Ticket, type TicketAssignee, type TicketPatch } from "./tickets.ts";
import { readView, watchView } from "./views.ts";

const NOT_WORK = ["epic", "test_humain"];

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const fileUrl = (p: string) => `/api/files?path=${encodeURIComponent(p)}`;

function runSummary(r: Run) {
  return {
    id: r.id,
    ticketId: r.ticketId,
    attempt: r.attempt,
    phase: r.phase,
    status: r.status,
    paused: !!r.paused,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    phaseTimes: r.phaseTimes,
    failedPhase: r.status === "running" || r.status === "ok" ? null : lastPhase(r),
    resumePhase: r.status === "ko" ? (r.resumePhase ?? null) : null,
    branch: r.branch,
    worktree: r.worktree,
    worker: r.worker,
    gates: r.gates,
    scope: r.scope,
    reviews: r.reviews,
    captures: r.captures.map(fileUrl),
    error: r.error,
    tokens: r.tokens,
  };
}

const ORDER = ["preparation", "travail", "controles", "relecture", "integration"] as const;
/** Dernière phase atteinte avant l'échec (phaseTimes garde l'heure d'entrée de chaque phase). */
const lastPhase = (r: Run) => [...ORDER].reverse().find((p) => r.phaseTimes[p] !== undefined) ?? null;

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

export interface ServerOptions<F extends ProductionFactory> {
  root: string;
  publicDirs?: string[];
  plugins?(factory: F): Record<string,boolean>;
  routes?(app: express.Express, active: () => F,
    wrap: (fn: (req: Request, res: Response) => unknown) => express.RequestHandler,
    body: (req: Request) => Record<string,unknown>, error: typeof HttpError): void;
  ui(app: express.Express): void;
}

export function createServer<M extends Manifest, Factory extends ProductionFactory<M>>(
  hub: Hub<M, Factory>, options: ServerOptions<Factory>
) {
  const telegram = new TelegramBridge(hub, options.root);
  void telegram.start();
  /** Le projet ouvert (l'API des tickets, runs, conversations porte toujours sur lui). */
  const F = (): Factory => {
    if (!hub.current) throw new HttpError(409, "Aucun projet ouvert : choisis ou crée un projet.");
    return hub.current;
  };
  const app = express();
  app.disable("x-powered-by");
  app.use((req, _res, next) => {
    const expected = req.get("X-Factory-Project");
    if (expected && (!hub.current || expected !== encodeURIComponent(realpathSync(hub.current.m.root))))
      return next(new HttpError(409, "Projet actif différent du dépôt demandé"));
    next();
  });
  app.use(express.json({ limit: "2mb" }));

  // --------------------------------------------------------------- vues calculées
  const ticketDto = (t: Ticket) => {
    const runs = F().runsOf(t.id);
    return { ...t, blockedBy: F().tickets.blockedBy(t), run: runs[0] ? runSummary(runs[0]) : null };
  };

  let pilotBusy = false;
  const refreshPilot = async () => {
    try {
      pilotBusy = hub.current ? await hub.current.pilotBusy() : false;
    } catch {
      pilotBusy = false;
    }
  };

  const factoryState = () => {
    const runs = F().allRuns();
    const finished = runs.filter((r) => r.status === "ok" || r.status === "ko");
    const okTickets = new Map<string, number>();
    for (const r of runs) if (r.status === "ok") okTickets.set(r.ticketId, Math.min(okTickets.get(r.ticketId) ?? 99, r.attempt));
    const firstTry = [...okTickets.values()].filter((a) => a === 1).length;
    const tokensIn = runs.reduce((s, r) => s + r.tokens.input, 0);
    const tokensOut = runs.reduce((s, r) => s + r.tokens.output, 0);
    return {
      paused: F().paused,
      parallel: F().parallel,
      running: runs.filter((r) => r.status === "running").map((r) => r.ticketId),
      model: F().model,
      pilot: { conversationId: F().pilotId, busy: pilotBusy },
      metrics: {
        done: runs.filter((r) => r.status === "ok").length,
        failed: runs.filter((r) => r.status === "ko").length,
        firstTryRate: okTickets.size ? firstTry / okTickets.size : null,
        medianMinutes: median(finished.filter((r) => r.endedAt).map((r) => ((r.endedAt as number) - r.startedAt) / 60000)),
        tokensIn,
        tokensOut,
      },
    };
  };

  const milestones = () => {
    const all = F().tickets.list();
    return F().m.tickets.milestones.map((ms) => {
      const work = all.filter((t) => t.milestone === ms.id && !NOT_WORK.includes(t.type) && t.status !== "abandonne");
      const gate = F().milestoneGates().get(ms.id);
      const done = work.filter((t) => t.status === "termine").length;
      const status = gate?.status ?? (work.length && done === work.length ? (F().m.factory.milestoneGate ? "en_cours" : "valide") : work.some((t) => t.status !== "brouillon") ? "en_cours" : "a_venir");
      return {
        id: ms.id,
        title: ms.title,
        total: work.length,
        done,
        status,
        readyForSheet: F().milestoneReadyForSheet(ms.id),
        generating: F().isGeneratingMilestoneSheet(ms.id),
        autoCheck: gate?.autoCheck ?? null,
        validation: F().milestoneValidation(ms.id),
      };
    });
  };

  const projects = () => ({ list: hub.list(), active: hub.activeSlug });

  const state = () => {
    if (!hub.current) return { project: null, projects: projects(), factory: null, conception: null, tickets: [], runs: [], milestones: [], timeline: [] };
    const runs = F().allRuns();
    const active = runs.filter((r) => r.status === "running");
    const recent = runs.filter((r) => r.status !== "running").slice(0, 50);
    return {
      project: { slug: hub.activeSlug, name: F().m.project.name, description: F().m.project.description, dir: F().m.root, phase: F().phase },
      projects: projects(),
      research: F().research.roles,
      factory: factoryState(),
      conception: F().conceptionView(),
      tickets: F().tickets.list().map(ticketDto),
      runs: [...active, ...recent].map(runSummary),
      milestones: milestones(),
      timeline: F().getTimeline().slice(-200),
    };
  };

  const wrap =
    (fn: (req: Request, res: Response) => unknown | Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
      try {
        const out = await fn(req, res);
        if (out !== undefined && !res.headersSent) res.json(out);
      } catch (e) {
        next(e);
      }
    };

  const body = (req: Request) => {
    if (req.method !== "GET" && !req.is("application/json")) throw new HttpError(415, "Content-Type: application/json attendu");
    return (req.body ?? {}) as Record<string, unknown>;
  };

  const sse = (res: Response) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write(": ok\n\n");
    return (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // --------------------------------------------------------------- config & état
  app.get(
    "/api/config",
    wrap(() => !hub.current ? { project: null, statuses: STATUSES, types: [], reviewers: [], milestones: [], links: [], projects: projects() } : ({
      project: { slug: hub.activeSlug, name: F().m.project.name, description: F().m.project.description, phase: F().phase },
      projects: projects(),
      plugins: options.plugins?.(F()) ?? {},
      statuses: STATUSES,
      types: F().m.tickets.types.map((t) => ({ id: t.id, label: t.label })),
      reviewers: F().m.agents.relecteurs.map((r) => ({
        id: r.id,
        label: r.label,
        description: [r.types?.length ? `types : ${r.types.join(", ")}` : "", r.labels?.length ? `labels : ${r.labels.join(", ")}` : "", r.when === "captures" ? "si captures" : ""]
          .filter(Boolean)
          .join(" · ") || "tous les tickets",
      })),
      milestones: F().m.tickets.milestones,
      budgets: F().m.budgets,
      links: F().m.ui.links,
    })),
  );

  app.get("/api/state", wrap(state));

  const streams = new Set<(e: string, d: unknown) => void>();
  let stateTimer: NodeJS.Timeout | undefined;
  let lastState = 0;
  const pushState = () => {
    if (!streams.size) return;
    const wait = 500 - (Date.now() - lastState);
    if (wait > 0) {
      stateTimer ??= setTimeout(() => {
        stateTimer = undefined;
        pushState();
      }, wait);
      return;
    }
    lastState = Date.now();
    void refreshPilot().then(() => {
      const s = state();
      for (const send of streams) send("state", s);
    });
  };
  const onTimeline = (e: unknown) => {
    for (const send of streams) send("timeline", e);
    pushState();
  };
  let localUrl = "";
  function publishAddress(f: Factory | null) {
    if (!localUrl || !f) return;
    try {
      const git = resolve(f.m.root, ".git");
      if (statSync(git).isDirectory()) writeFileSync(resolve(git, "factory-url"), localUrl + "\n");
    } catch { console.warn("Adresse locale indisponible pour les skills, utiliser USINE_URL"); }
  }
  let bound: Factory | null = null;
  const bind = (f: Factory | null) => {
    if (bound) {
      bound.off("changed", pushState);
      bound.tickets.off("changed", pushState);
      bound.off("timeline", onTimeline);
    }
    bound = f;
    publishAddress(f);
    if (f) {
      F().on("changed", pushState);
      F().tickets.on("changed", pushState);
      F().on("timeline", onTimeline);
    }
    lastState = 0;
    pushState();
  };
  hub.on("switched", bind);
  bind(hub.current);
  const heartbeat = setInterval(() => {
    lastState = 0;
    pushState();
  }, 15_000);

  app.get("/api/stream", async (req, res) => {
    const send = sse(res);
    await refreshPilot();
    send("state", state());
    streams.add(send);
    req.on("close", () => streams.delete(send));
  });

  // --------------------------------------------------------------- mesures
  app.get("/api/metrics", wrap(() => F().metricsView()));

  options.routes?.(app, F, wrap, body, HttpError);

  // --------------------------------------------------------------- personnel (modèles, réflexion, limites)
  mountProviderAuth(app, () => F().providerAccounts());
  app.get("/api/staff", wrap(() => F().staffView()));
  app.put(
    "/api/staff",
    wrap(async (req) => {
      const b = body(req);
      return F().updateStaff(b as Parameters<Factory["updateStaff"]>[0]);
    }),
  );

  // --------------------------------------------------------------- Telegram (pilote à distance, notifications)
  const tg = (fn: () => unknown) =>
    wrap(async () => {
      try {
        return await fn();
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
    });
  app.get("/api/telegram", wrap(() => telegram.view()));
  app.put("/api/telegram", (req, res, next) => tg(() => telegram.update(body(req) as Parameters<TelegramBridge["update"]>[0]))(req, res, next));
  app.post("/api/telegram/pair", tg(() => telegram.startPairing()));
  app.post("/api/telegram/unlink", tg(() => telegram.unlink()));
  app.post("/api/telegram/test", tg(() => telegram.test()));

  // --------------------------------------------------------------- continuer le jeu (nouveau cycle de conception)
  app.post(
    "/api/conception/continue",
    wrap(async (req) => {
      const intent = body(req).intent;
      if (typeof intent !== "string" || !intent.trim()) throw new HttpError(400, "Dis ce que tu veux pour la suite du jeu (intent)");
      await F().continueConception(intent.trim());
      return F().conceptionView();
    }),
  );

  // --------------------------------------------------------------- projets (hub)
  app.get("/api/projects", wrap(projects));

  app.post(
    "/api/projects",
    wrap(async (req, res) => {
      const b = body(req);
      if (typeof b.name !== "string" || !b.name.trim()) throw new HttpError(400, "Nom du jeu obligatoire");
      const refs = Array.isArray(b.references) ? b.references.map(String).filter((x) => x.trim()) : typeof b.references === "string" && b.references.trim() ? [b.references.trim()] : [];
      const p = await hub.create({ name: b.name, description: typeof b.description === "string" ? b.description : "", dir: typeof b.dir === "string" ? b.dir : undefined, references: refs });
      if (b.open !== false) await hub.open(p.slug);
      res.status(201);
      return { project: p, ...projects() };
    }),
  );

  app.post(
    "/api/projects/register",
    wrap((req) => {
      const dir = body(req).dir;
      if (typeof dir !== "string" || !dir.trim()) throw new HttpError(400, "dir obligatoire");
      return { project: hub.register(dir), ...projects() };
    }),
  );

  app.post(
    "/api/projects/:slug/open",
    wrap(async (req) => {
      await hub.open(String(req.params.slug));
      return projects();
    }),
  );

  // --------------------------------------------------------------- conception
  app.patch("/api/conception/design", wrap(async req => {
    const b = body(req);
    const f = F();
    if (b.project !== f.m.root) throw new DesignConflict("Le projet actif a changé.");
    return f.updateDesign(Number(b.cycle), b.changes as DesignChange[]);
  }));

  app.get("/api/conception", wrap(() => F().conceptionView()));

  app.post(
    "/api/conception/answers",
    wrap(async (req) => {
      const answers = body(req).answers;
      if (!answers || typeof answers !== "object") throw new HttpError(400, "answers : objet { idQuestion: réponse } attendu");
      await F().answerQuestions(answers as Record<string, unknown>);
      return F().conceptionView();
    }),
  );

  app.post(
    "/api/conception/upload",
    express.raw({ type: () => true, limit: "200mb" }),
    wrap(async (req) => {
      const name = String(req.query.name ?? "");
      if (!name) throw new HttpError(400, "?name=<nom du fichier> manquant");
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "Fichier vide");
      const f = F();
      if (req.query.project && req.query.project !== f.m.root) throw new DesignConflict("Le projet actif a changé.");
      return { path: await f.saveUpload(name, req.body, req.query.kind === "piece" ? "piece" : "asset") };
    }),
  );

  app.post(
    "/api/conception/assets",
    wrap(async (req) => {
      const d = body(req).decisions;
      if (!Array.isArray(d)) throw new HttpError(400, "decisions : liste attendue");
      for (const x of d as Record<string, unknown>[])
        if (![null, "fichier", "generer", "inutile"].includes(x.decision as string | null)) throw new HttpError(400, `décision invalide pour ${String(x.id)}`);
      await F().answerAssets(d as Parameters<Factory["answerAssets"]>[0]);
      return F().conceptionView();
    }),
  );

  app.post(
    "/api/conception/message",
    wrap(async (req) => {
      const b = body(req);
      const images = Array.isArray(b.images) ? b.images.filter((x): x is string => typeof x === "string") : [];
      const text = typeof b.text === "string" ? b.text.trim() : "";
      if (!text && !images.length) throw new HttpError(400, "Texte vide");
      await F().conceptionMessage(text, images);
      return F().conceptionView();
    }),
  );

  app.post(
    "/api/conception/milestones",
    wrap(async (req, res) => {
      const b = body(req);
      const id = typeof b.id === "string" ? b.id.trim() : "";
      const title = typeof b.title === "string" ? b.title.trim() : "";
      if (!id || !title) throw new HttpError(400, "id et title obligatoires");
      const objectif = typeof b.objectif === "string" && b.objectif.trim() ? b.objectif.trim() : undefined;
      const sortie = Array.isArray(b.sortie)
        ? b.sortie.map((x) => String(x).trim()).filter(Boolean)
        : typeof b.sortie === "string"
          ? b.sortie.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
          : undefined;
      const afterId = b.afterId === undefined ? undefined : b.afterId === null || b.afterId === "" ? null : String(b.afterId);
      const notify = b.notify === undefined ? true : Boolean(b.notify);
      try {
        const milestone = await F().insertMilestone({ id, title, objectif, sortie, afterId, notify });
        res.status(201);
        return { milestone, conception: F().conceptionView(), milestones: milestones() };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new HttpError(/invalide|obligatoire/i.test(msg) ? 400 : 409, msg);
      }
    }),
  );

  app.post(
    "/api/conception/:decision",
    wrap(async (req) => {
      const note = body(req).note;
      const n = typeof note === "string" && note.trim() ? note.trim() : null;
      if (req.params.decision === "approve") await F().approveConception(n, body(req).revision as string | undefined);
      else if (req.params.decision === "reject") await F().rejectConception(n ?? "");
      else throw new HttpError(404, "Décision inconnue (approve | reject)");
      return F().conceptionView();
    }),
  );

  // --------------------------------------------------------------- tickets
  app.get(
    "/api/tickets",
    wrap(() => F().tickets.list().map(ticketDto)),
  );

  app.get(
    "/api/tickets/:id",
    wrap((req) => {
      const t = F().tickets.get(String(req.params.id));
      if (!t) throw new HttpError(404, "Ticket introuvable");
      return { ticket: ticketDto(t), runs: F().runsOf(t.id).map(runSummary), history: F().getTimeline().filter((e) => e.ticketId === t.id) };
    }),
  );

  const PATCHABLE = ["title", "status", "type", "priority", "milestone", "labels", "depends", "files", "body", "thinking", "captures", "assignee"] as const;
  const pickPatch = (b: Record<string, unknown>): TicketPatch => {
    const out: Record<string, unknown> = {};
    for (const k of PATCHABLE) if (k in b) out[k] = b[k];
    if ("assignee" in out) {
      const v = out.assignee;
      if (v !== null && v !== "pilote" && v !== "ouvrier" && v !== "humain" && !isExternalAssignee(v)) {
        throw new HttpError(400, "assignee invalide (attendu pilote | ouvrier | humain | externe | externe:<nom> | null)");
      }
      out.assignee = v as TicketAssignee;
    }
    return out as TicketPatch;
  };

  app.post(
    "/api/tickets",
    wrap((req, res) => {
      const b = body(req);
      if (typeof b.title !== "string" || !b.title.trim()) throw new HttpError(400, "Titre obligatoire");
      const status = (b.status as string | undefined) ?? "brouillon";
      if (status !== "brouillon" && status !== "pret") throw new HttpError(400, "À la création, seuls « brouillon » et « pret » sont acceptés");
      const t = F().tickets.create({ ...pickPatch(b), title: b.title.trim(), status }, "humain");
      res.status(201);
      return ticketDto(t);
    }),
  );

  app.patch(
    "/api/tickets/:id",
    wrap((req) => {
      const t = F().tickets.get(String(req.params.id));
      if (!t) throw new HttpError(404, "Ticket introuvable");
      const patch = pickPatch(body(req));
      if (FACTORY_STATUSES.includes(t.status) && Object.keys(patch).some((k) => k !== "priority"))
        throw new HttpError(409, "Ticket dans la factory : seule la priorité se modifie. Utilise l'action « arreter » d'abord.");
      if (patch.status && FACTORY_STATUSES.includes(patch.status)) throw new HttpError(400, `Le statut « ${patch.status} » est posé par la factory`);
      if (patch.status === "test_humain" && t.status !== "test_humain") throw new HttpError(400, "Le statut « test_humain » est posé par la factory");
      return ticketDto(F().tickets.update(t.id, patch, "humain"));
    }),
  );

  app.post(
    "/api/tickets/:id/comment",
    wrap(async (req) => {
      const b = body(req);
      const images = Array.isArray(b.images) ? b.images.filter((x): x is string => typeof x === "string") : [];
      const text = typeof b.text === "string" ? b.text.trim() : "";
      if (!text && !images.length) throw new HttpError(400, "Texte vide");
      await F().comment(String(req.params.id), text, images);
      return { ok: true };
    }),
  );

  app.post(
    "/api/tickets/:id/action",
    wrap(async (req) => {
      const b = body(req);
      const images = Array.isArray(b.images) ? b.images.filter((x): x is string => typeof x === "string") : [];
      await F().action(String(req.params.id), String(b.action ?? ""), typeof b.note === "string" && b.note.trim() ? b.note.trim() : null, images);
      return ticketDto(F().tickets.require(String(req.params.id)));
    }),
  );

  // --------------------------------------------------------------- assistance IA externe (/api/assist/*)
  app.get("/api/assist/guide", (req, res, next) => {
    try {
      const proto = req.protocol || "http";
      const host = req.get("host") || new URL(localUrl).host;
      res.type("text/markdown; charset=utf-8").send(F().assistGuide(`${proto}://${host}`));
    } catch (e) {
      next(e);
    }
  });
  app.get("/api/assist/context", wrap(() => F().assistContext()));
  app.get("/api/assist/tickets/:id", wrap((req) => F().assistTicket(String(req.params.id))));
  app.post(
    "/api/assist/tickets",
    wrap(async (req, res) => {
      const b = body(req);
      if (typeof b.title !== "string" || !b.title.trim()) throw new HttpError(400, "title obligatoire");
      try {
        const out = await F().assistCreateTicket(b as Parameters<Factory["assistCreateTicket"]>[0]);
        res.status(201);
        return { ...out, ticket: ticketDto(out.ticket) };
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
    }),
  );
  app.post(
    "/api/assist/tickets/:id/claim",
    wrap(async (req) => {
      const b = body(req);
      try {
        const out = await F().assistClaimTicket(String(req.params.id), {
          agent: typeof b.agent === "string" ? b.agent : undefined,
          prepareWorktree: b.prepareWorktree !== false,
          fresh: b.fresh === true,
          stopWorker: b.stopWorker === true,
          note: typeof b.note === "string" ? b.note : undefined,
        });
        return { ...out, ticket: ticketDto(out.ticket) };
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
    }),
  );
  app.post(
    "/api/assist/tickets/:id/complete",
    wrap(async (req) => {
      const b = body(req);
      try {
        const out = await F().assistCompleteTicket(String(req.params.id), {
          agent: typeof b.agent === "string" ? b.agent : undefined,
          summary: typeof b.summary === "string" ? b.summary : undefined,
          mode: b.mode === "worktree" || b.mode === "direct" ? b.mode : undefined,
          skipCheck: b.skipCheck === true,
          skipSmoke: b.skipSmoke === true,
          commitChanges: b.commitChanges !== false,
          allowEmpty: b.allowEmpty === true,
          notifyPilot: b.notifyPilot !== false,
        });
        return { ...out, ticket: ticketDto(out.ticket) };
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
    }),
  );
  app.post(
    "/api/assist/tickets/:id/release",
    wrap(async (req) => {
      const b = body(req);
      try {
        const out = await F().assistReleaseTicket(String(req.params.id), {
          to: b.to === "worker" || b.to === "draft" || b.to === "blocked" ? b.to : undefined,
          reason: typeof b.reason === "string" ? b.reason : undefined,
          removeWorktree: b.removeWorktree !== false,
          agent: typeof b.agent === "string" ? b.agent : undefined,
        });
        return { ticket: ticketDto(out.ticket) };
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
    }),
  );
  app.post(
    "/api/assist/tickets/:id/comment",
    wrap(async (req) => {
      const b = body(req);
      if (typeof b.text !== "string" || !b.text.trim()) throw new HttpError(400, "text obligatoire");
      const out = await F().assistCommentTicket(
        String(req.params.id),
        b.text.trim(),
        typeof b.agent === "string" ? b.agent : undefined,
        b.notifyPilot === true,
      );
      return { ticket: ticketDto(out.ticket) };
    }),
  );

  // Bouton « Générer la fiche de test » : exécute les contrôles/vidéos auto possibles et demande la fiche pré-remplie au pilote.
  app.post(
    "/api/milestones/:id/fiche",
    wrap(async (req) => {
      try {
        return await F().generateMilestoneSheet(String(req.params.id));
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }),
  );

  // Bouton « Valider le jalon » : valide son ticket de test et les validations humaines qu'il englobe.
  app.post(
    "/api/milestones/:id/valider",
    wrap(async (req) => {
      const b = body(req);
      try {
        await F().validateMilestone(String(req.params.id), typeof b.note === "string" && b.note.trim() ? b.note.trim() : undefined);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
      return milestones().find((x) => x.id === req.params.id);
    }),
  );

  // --------------------------------------------------------------- runs, conversations
  app.get(
    "/api/runs/:runId/diff",
    wrap(async (req, res) => {
      const r = F().allRuns().find((x) => x.id === req.params.runId);
      if (!r) throw new HttpError(404, "Run introuvable");
      const diff = r.status === "running" && existsSync(r.worktree) ? await F().git.diff(r.worktree, r.base) : await F().git.branchDiff(r.branch, r.base);
      res.type("text/plain; charset=utf-8").send(diff);
    }),
  );

  const cidOf = (req: Request) => {
    const cid = Number(req.params.cid);
    if (!Number.isInteger(cid) || cid <= 0) throw new HttpError(400, "Identifiant de conversation invalide");
    return cid;
  };

  app.get(
    "/api/conversations/:cid",
    wrap(async (req) => {
      const cid = cidOf(req);
      return readView(await F().conversation(cid), cid, F().agentInfo(cid));
    }),
  );

  app.get("/api/conversations/:cid/stream", async (req, res, next) => {
    try {
      const cid = cidOf(req);
      const conv = await F().conversation(cid);
      const send = sse(res);
      const stop = await watchView(conv, cid, F().agentInfo(cid), (v) => send("view", v));
      req.on("close", () => void stop());
    } catch (e) {
      next(e);
    }
  });

  app.get("/api/research", wrap(() => F().research.pending()));
  app.post("/api/research/:id", wrap(async req => {
    const { accept } = body(req);
    if (typeof accept !== "boolean" || !req.is("application/json") ||
        (req.headers.origin && new URL(req.headers.origin).host !== req.get("host")))
      throw new HttpError(400, "Décision invalide");
    await F().research.decide(String(req.params.id), accept);
    pushState();
    return { ok: true };
  }));

  app.get("/api/doctor", wrap(async () => ({ conversationId: await F().doctorId() })));
  app.post("/api/doctor/message", wrap(async (req) => {
    const b = body(req);
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!text) throw new HttpError(400, "Texte vide");
    return { conversationId: await F().doctorMessage(text) };
  }));

  app.post(
    "/api/pilot/message",
    wrap(async (req) => {
      const b = body(req);
      const images = Array.isArray(b.images) ? b.images.filter((x): x is string => typeof x === "string") : [];
      const text = typeof b.text === "string" ? b.text.trim() : "";
      if (!text && !images.length) throw new HttpError(400, "Texte vide");
      await F().humanMessage(text || "(voir les images jointes)", images);
      return { ok: true };
    }),
  );

  app.post(
    "/api/pilot/reset",
    wrap(async () => {
      await F().resetPilot();
      return { ok: true };
    }),
  );

  // --------------------------------------------------------------- pilotage de la factory
  app.post(
    "/api/factory/:action",
    wrap(async (req) => {
      if (req.params.action === "pause") await F().setPaused(true);
      else if (req.params.action === "resume") await F().setPaused(false);
      else throw new HttpError(404, "Action inconnue");
      return factoryState();
    }),
  );

  app.put(
    "/api/factory/parallel",
    wrap(async (req) => {
      const n = Number(body(req).parallel);
      if (!Number.isInteger(n) || n < 1 || n > 8) throw new HttpError(400, "parallel : entier de 1 à 8");
      await F().setParallel(n);
      return factoryState();
    }),
  );

  // --------------------------------------------------------------- snapshots & rollback
  app.get(
    "/api/snapshots",
    wrap(() => F().listSnapshots()),
  );

  app.post(
    "/api/snapshots",
    wrap(async (req, res) => {
      const b = body(req);
      const name = typeof b.name === "string" ? b.name.trim() : "";
      const note = typeof b.note === "string" ? b.note.trim() : "";
      if (!name) throw new HttpError(400, "Nom du snapshot obligatoire");
      res.status(201).json(await F().createSnapshot(name, note));
    }),
  );

  app.post(
    "/api/snapshots/rollback",
    wrap(async (req) => {
      const b = body(req);
      const tag = typeof b.tag === "string" ? b.tag.trim() : "";
      if (!tag) throw new HttpError(400, "Tag du snapshot obligatoire");
      return F().rollbackSnapshot(tag);
    }),
  );

  app.delete(
    "/api/snapshots",
    wrap(async (req) => {
      const tag = String(req.query.tag ?? "").trim();
      if (!tag) throw new HttpError(400, "Paramètre tag obligatoire");
      await F().deleteSnapshot(tag);
      return { ok: true };
    }),
  );

  // --------------------------------------------------------------- fichiers
  const roots = () =>
    ["docs", "assets_utilisateur", ...options.publicDirs ?? [], F().m.factory.data, F().m.factory.worktrees]
      .map((p) => resolve(F().m.root, p))
      .filter(existsSync)
      .map((p) => realpathSync(p));


  app.get(
    "/api/files",
    wrap((req, res) => {
      const p = String(req.query.path ?? "");
      if (!p) throw new HttpError(400, "path manquant");
      const abs = isAbsolute(p) ? p : resolve(F().m.root, p);
      if (!existsSync(abs)) throw new HttpError(404, "Fichier introuvable");
      const real = realpathSync(abs);
      const ok = roots().some((r) => {
        const rel = relative(r, real);
        return rel && !rel.startsWith("..") && !isAbsolute(rel);
      });
      const type = TYPES[extname(real).toLowerCase()];
      if (!ok || !type || !statSync(real).isFile()) throw new HttpError(403, "Fichier hors des dossiers autorisés");
      res.type(type).send(readFileSync(real));
    }),
  );

  // --------------------------------------------------------------- web statique
  options.ui(app);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof DesignConflict ? 409 : err instanceof HttpError ? err.status : /introuvable|inconnu/i.test(String((err as Error)?.message)) ? 404 : 400;
    if (!(err instanceof HttpError)) console.error("[api]", (err as Error)?.message ?? err);
    if (!res.headersSent) res.status(status).json({ error: (err as Error)?.message ?? String(err) });
  });

  return {
    listen(port: number): Promise<Server> {
      return new Promise((ok, ko) => {
        const s = app.listen(port, "127.0.0.1", () => {
          const address = s.address();
          if (address && typeof address !== "string") localUrl = "http://" + address.address + ":" + address.port;
          publishAddress(hub.current);
          ok(s);
        });
        s.on("error", ko);
      });
    },
    close() {
      void telegram.stop();
      clearInterval(heartbeat);
      clearTimeout(stateTimer);
    },
  };
}
