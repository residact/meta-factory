// Petits outils partagés : lancer une commande bornée dans le temps, journaliser, formater.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface RunResult { code: number; out: string; timedOut: boolean; durationMs: number }

/**
 * Lance `command` dans bash, dans son propre groupe de processus (un délai dépassé tue tout le groupe).
 * La sortie (stdout + stderr mêlés) est gardée en entier en mémoire jusqu'à 4 Mo et copiée dans `logFile` si donné.
 */
export function run(
  command: string,
  opts: { cwd: string; timeoutMs?: number; env?: Record<string, string>; logFile?: string; signal?: AbortSignal },
): Promise<RunResult> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    if (opts.logFile) mkdirSync(dirname(opts.logFile), { recursive: true });
    const log = opts.logFile ? createWriteStream(opts.logFile) : undefined;
    log?.write(`$ ${command}\n# cwd ${opts.cwd}\n`);
    const child = spawn("bash", ["-c", command], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let timedOut = false;
    const take = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (out.length < 4_000_000) out += text;
      log?.write(text);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    const timer = opts.timeoutMs ? setTimeout(() => ((timedOut = true), kill()), opts.timeoutMs) : undefined;
    const onAbort = () => kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("close", (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      const durationMs = Date.now() - started;
      log?.end(`\n# exit ${code}${timedOut ? " (délai dépassé)" : ""} en ${Math.round(durationMs / 1000)} s\n`);
      resolvePromise({ code: timedOut ? 124 : (code ?? 1), out, timedOut, durationMs });
    });
  });
}

/** Les dernières lignes utiles d'une sortie, pour un extrait lisible par un humain ou un modèle. */
export function tail(text: string, lines = 40, maxChars = 6000): string {
  const kept = text.split("\n").filter((l) => l.trim() !== "").slice(-lines).join("\n");
  return kept.length > maxChars ? `…${kept.slice(-maxChars)}` : kept;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function minutes(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 90 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")}`;
}

/** Vrai si `file` est couvert par un motif de la liste (un motif qui finit par « / » couvre tout le dossier). */
export function covered(file: string, patterns: string[]): boolean {
  return patterns.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));
}

export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (all, k: string) => vars[k] ?? all);
}

/** Sémaphore FIFO bornant la concurrence des appels asynchrones (ex. requêtes au serveur LLM local). */
export class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  private limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, Math.round(limit) || 1);
  }

  setLimit(limit: number) {
    this.limit = Math.max(1, Math.round(limit) || 1);
    this.drain();
  }

  private drain() {
    while (this.active < this.limit && this.queue.length > 0) {
      this.active++;
      const next = this.queue.shift()!;
      next();
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) {
      this.active++;
    } else {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    try {
      return await fn();
    } finally {
      this.active--;
      this.drain();
    }
  }
}

