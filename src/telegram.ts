// Bot Telegram de l'usine : parler au pilote (texte, photos) et être prévenu quand l'humain a quelque chose à faire.
// Réglages hors des dépôts (le jeton est un secret) : .usine/telegram.json de l'usine, en 0600.
// Un seul chat est autorisé : il s'appaire en envoyant au bot « /start <code> », le code étant affiché dans la web UI.
import { randomInt } from "node:crypto";
import QRCode from "qrcode";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Hub } from "./hub.ts";
import type { Manifest } from "./config.ts";
import type { ProductionFactory } from "./production.ts";



const API = process.env.USINE_TELEGRAM_API ?? "https://api.telegram.org";

export interface TelegramNotify { testHumain: boolean; jalon: boolean; bloque: boolean }
interface Config {
  token: string | null; enabled: boolean; chatId: number | null; chatName: string | null;
  uiUrl: string; notify: TelegramNotify; offset: number;
}
interface Update {
  update_id: number;
  message?: { message_id: number; chat: { id: number; type: string; title?: string; username?: string; first_name?: string }; text?: string; caption?: string; photo?: { file_id: string; width: number }[]; document?: { file_id: string; file_name?: string; mime_type?: string } };
}

const DEFAULTS: Config = {
  token: null, enabled: false, chatId: null, chatName: null, uiUrl: "http://127.0.0.1:4800/",
  notify: { testHumain: true, jalon: true, bloque: true }, offset: 0,
};

export class TelegramBridge {
  private cfg: Config;
  private bot: string | null = null;
  private error: string | null = null;
  private pair: { code: string; until: number; link: string | null; qr: string | null } | null = null;
  private poller: AbortController | null = null;
  private watcher: NodeJS.Timeout | null = null;
  private known: Map<string, Set<string>> | null = null; // projet → clés déjà signalées

  private readonly file: string;
  constructor(private readonly hub: Pick<Hub<Manifest,ProductionFactory>, "current" | "activeSlug">, root: string) {
    this.file = process.env.USINE_TELEGRAM ?? join(root, ".usine", "telegram.json");
    this.cfg = { ...DEFAULTS, ...(existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as Partial<Config>) : {}) };
    this.cfg.notify = { ...DEFAULTS.notify, ...this.cfg.notify };
  }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(this.cfg, null, 2)}\n`, { mode: 0o600 });
    chmodSync(this.file, 0o600);
  }

  /** État pour l'interface : jamais le jeton lui-même. */
  view() {
    const t = this.cfg.token;
    return {
      configured: !!t,
      token: t ? `${t.slice(0, 4)}…${t.slice(-4)}` : null,
      enabled: this.cfg.enabled,
      running: !!this.poller,
      bot: this.bot,
      error: this.error,
      chat: this.cfg.chatId ? { id: this.cfg.chatId, name: this.cfg.chatName } : null,
      // link : lien direct qui ouvre le bot et envoie « /start CODE » ; qr : ce lien en QR code (SVG), à scanner avec le téléphone.
      pairing: this.pair && this.pair.until > Date.now()
        ? { code: this.pair.code, until: new Date(this.pair.until).toISOString(), link: this.pair.link, qr: this.pair.qr }
        : null,
      uiUrl: this.cfg.uiUrl,
      notify: this.cfg.notify,
    };
  }

  async update(p: { token?: string | null; enabled?: boolean; uiUrl?: string; notify?: Partial<TelegramNotify> }) {
    if (p.token !== undefined) {
      const token = p.token?.trim() || null;
      if (token && !/^\d+:[\w-]{30,}$/.test(token)) throw new Error("Jeton invalide : il ressemble à 123456789:AA… (donné par @BotFather).");
      if (token) await this.call("getMe", {}, token); // vérifie le jeton avant de l'enregistrer
      if (token !== this.cfg.token) Object.assign(this.cfg, { token, chatId: null, chatName: null, offset: 0 });
    }
    if (p.uiUrl !== undefined) {
      if (!/^https?:\/\/\S+$/.test(p.uiUrl.trim())) throw new Error("Adresse de l'interface invalide (http://… attendu).");
      this.cfg.uiUrl = p.uiUrl.trim().replace(/\/?$/, "/");
    }
    if (p.notify) this.cfg.notify = { ...this.cfg.notify, ...p.notify };
    if (p.enabled !== undefined) this.cfg.enabled = !!p.enabled;
    if (this.cfg.enabled && !this.cfg.token) throw new Error("Donne d'abord le jeton du bot.");
    this.save();
    await this.restart();
    return this.view();
  }

  /** Nouveau code d'appairage, valable 10 minutes. */
  async startPairing() {
    if (!this.cfg.token || !this.cfg.enabled) throw new Error("Active d'abord le bot (jeton + activé).");
    const code = String(randomInt(100000, 1000000));
    const link = this.bot?.startsWith("@") ? `https://t.me/${this.bot.slice(1)}?start=${code}` : null;
    const qr = link ? await QRCode.toString(link, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#151010", light: "#ffffff" } }) : null;
    this.pair = { code, until: Date.now() + 10 * 60_000, link, qr };
    return this.view();
  }

  unlink() {
    Object.assign(this.cfg, { chatId: null, chatName: null });
    this.save();
    return this.view();
  }

  async test() {
    if (!this.cfg.chatId) throw new Error("Aucun chat relié : appaire d'abord le bot.");
    await this.send(this.cfg.chatId, "✅ Usine reliée : tu recevras ici les validations humaines à faire, et tu peux écrire au pilote.");
    return this.view();
  }

  // ------------------------------------------------------------------ cycle de vie

  async start() {
    await this.restart();
  }

  async stop() {
    this.poller?.abort();
    this.poller = null;
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
  }

  private async restart() {
    await this.stop();
    this.bot = null;
    this.error = null;
    if (!this.cfg.enabled || !this.cfg.token) return;
    try {
      const me = (await this.call("getMe", {})) as { username?: string };
      this.bot = me.username ? `@${me.username}` : "bot";
      await this.call("setMyCommands", {
        commands: [
          { command: "etat", description: "État de l'usine et du jalon" },
          { command: "tests", description: "Validations humaines en attente" },
          { command: "pause", description: "Mettre l'usine en pause" },
          { command: "reprendre", description: "Reprendre l'usine" },
        ],
      }).catch(() => {});
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      return;
    }
    const ac = new AbortController();
    this.poller = ac;
    void this.poll(ac.signal);
    this.known = null;
    this.watcher = setInterval(() => void this.watch().catch(() => {}), 15_000);
    void this.watch().catch(() => {});
  }

  private async poll(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const updates = (await this.call("getUpdates", { offset: this.cfg.offset, timeout: 50, allowed_updates: ["message"] }, undefined, signal)) as Update[];
        for (const u of updates) {
          this.cfg.offset = u.update_id + 1;
          this.save();
          void this.handle(u).catch((e) => u.message && this.send(u.message.chat.id, `⚠️ ${e instanceof Error ? e.message : String(e)}`).catch(() => {}));
        }
        this.error = null;
      } catch (e) {
        if (signal.aborted) return;
        this.error = e instanceof Error ? e.message : String(e);
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
  }

  // ------------------------------------------------------------------ messages reçus

  private async handle(u: Update) {
    const msg = u.message;
    if (!msg) return;
    const chat = msg.chat.id;
    const text = (msg.text ?? msg.caption ?? "").trim();
    const start = /^\/start(?:@\w+)?\s*(\d{6})?/.exec(text);
    if (start) {
      if (this.pair && this.pair.until > Date.now() && start[1] === this.pair.code) {
        this.cfg.chatId = chat;
        this.cfg.chatName = msg.chat.title ?? (msg.chat.username ? `@${msg.chat.username}` : msg.chat.first_name ?? String(chat));
        this.pair = null;
        this.save();
        await this.send(chat, "✅ Chat relié à l'usine. /etat, /tests, ou écris simplement au pilote.");
        this.known = null; // le prochain passage résume ce qui attend déjà
        return;
      }
      if (chat !== this.cfg.chatId) return void (await this.send(chat, "Code d'appairage invalide ou expiré : demande-en un dans la web UI (Personnel → Telegram)."));
    }
    if (chat !== this.cfg.chatId) return; // un inconnu n'obtient rien
    const f = this.hub.current;
    if (!f) return void (await this.send(chat, "Aucun projet ouvert dans l'usine."));
    const cmd = /^\/(\w+)/.exec(text)?.[1];
    if (cmd === "etat" || cmd === "start") return void (await this.send(chat, this.status()));
    if (cmd === "tests") return void (await this.send(chat, this.pendingText() || "Rien n'attend de validation humaine."));
    if (cmd === "pause" || cmd === "reprendre") {
      await f.setPaused(cmd === "pause");
      return void (await this.send(chat, cmd === "pause" ? "⏸ Usine en pause (les tâches en cours reprendront où elles étaient)." : "▶️ Usine relancée."));
    }
    // Tout le reste va au pilote ; les photos et images deviennent des pièces jointes (hors git).
    const images: string[] = [];
    const fileId = msg.photo?.length ? msg.photo[msg.photo.length - 1].file_id : msg.document?.mime_type?.startsWith("image/") ? msg.document.file_id : null;
    if (fileId) {
      const file = (await this.call("getFile", { file_id: fileId })) as { file_path: string };
      const res = await fetch(`${API}/file/bot${this.cfg.token}/${file.file_path}`, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`Téléchargement de l'image impossible (HTTP ${res.status})`);
      const ext = file.file_path.split(".").pop() ?? "jpg";
      images.push(await f.saveUpload(`telegram-${u.update_id}.${ext}`, Buffer.from(await res.arrayBuffer()), "piece"));
    }
    if (!text && !images.length) return;
    await this.send(chat, f.paused ? "📨 Transmis au pilote (l'usine est en pause : il répondra quand même)." : "📨 Transmis au pilote…");
    await this.call("sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {});
    const typing = setInterval(() => void this.call("sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {}), 5000);
    try {
      const answer = await f.askPilot(text || "(voir l'image jointe)", images, `telegram:${u.update_id}`);
      await this.send(chat, `🧭 Pilote : ${answer}`);
    } finally {
      clearInterval(typing);
    }
  }

  private status(): string {
    const f = this.hub.current!;
    const t = f.tickets.list();
    const n = (s: string) => t.filter((x) => x.status === s).length;
    const ms = f.currentMilestone();
    const v = ms ? f.milestoneValidation(ms) : null;
    return [
      `🏭 ${f.m.project.name} — ${f.phase}${f.paused ? " (en pause)" : ""}`,
      `Jalon courant : ${ms ?? "aucun"}${v ? ` — test humain ${v.ticketId}, ${v.canValidate ? "prêt à valider" : v.blocker}` : ""}`,
      `Tickets : ${n("en_cours") + n("verification") + n("revue")} en usine, ${n("pret")} prêts, ${n("bloque")} bloqués, ${n("test_humain")} pour toi, ${n("termine")} terminés`,
      `${this.cfg.uiUrl}#/arbre`,
    ].join("\n");
  }

  private pendingText(): string {
    const f = this.hub.current!;
    const items = f.tickets.list().filter((x) => x.status === "test_humain");
    return items.map((x) => `• ${x.id} ${x.title}\n  ${this.cfg.uiUrl}#/ticket/${x.id}`).join("\n");
  }

  // ------------------------------------------------------------------ notifications

  /** Compare ce qui attend l'humain à ce qui a déjà été signalé, et prévient pour le nouveau. */
  private async watch() {
    const f = this.hub.current;
    const chat = this.cfg.chatId;
    if (!f || !chat) return;
    const slug = this.hub.activeSlug ?? "?";
    const keys = new Map<string, string>();
    const n = this.cfg.notify;
    for (const t of f.tickets.list()) {
      const link = `${this.cfg.uiUrl}#/ticket/${t.id}`;
      if (n.testHumain && t.status === "test_humain") {
        const kind = /^Question/.test(t.title) ? "❓ Question du pilote" : t.type === "test_humain" ? "🧪 Test humain" : "🔀 Fusion à valider";
        keys.set(`th:${t.id}`, `${kind} — ${t.id} ${t.title}\n${link}`);
      }
      if (n.bloque && t.status === "bloque") keys.set(`bl:${t.id}`, `⛔ Ticket bloqué — ${t.id} ${t.title}\n${link}`);
    }
    if (n.jalon) {
      for (const ms of f.m.tickets.milestones) {
        const v = f.milestoneValidation(ms.id);
        if (v?.canValidate) {
          const extra = v.folded.length ? ` (englobe ${v.folded.join(", ")})` : "";
          keys.set(`ms:${ms.id}:${v.sheet?.at ?? ""}`, `🏁 Jalon ${ms.id} prêt à valider : fiche complète, ${v.sheet?.scenarios ?? 0} scénarios${extra}\n${this.cfg.uiUrl}#/ticket/${v.ticketId}`);
        }
      }
    }
    this.known ??= new Map();
    const seen = this.known.get(slug);
    if (!seen) {
      // Premier passage (démarrage, appairage, changement de projet) : un résumé plutôt qu'une rafale.
      this.known.set(slug, new Set(keys.keys()));
      if (keys.size) await this.send(chat, `📋 ${f.m.project.name} : ${keys.size} chose(s) t'attendent.\n\n${[...keys.values()].join("\n\n")}`);
      return;
    }
    for (const [k, text] of keys) if (!seen.has(k)) await this.send(chat, text);
    this.known.set(slug, new Set(keys.keys()));
  }

  // ------------------------------------------------------------------ API Telegram

  private async send(chat: number, text: string) {
    for (let i = 0; i < text.length || i === 0; i += 4000) {
      await this.call("sendMessage", { chat_id: chat, text: text.slice(i, i + 4000), link_preview_options: { is_disabled: true } });
    }
  }

  private async call(method: string, params: Record<string, unknown>, token = this.cfg.token, signal?: AbortSignal): Promise<unknown> {
    if (!token) throw new Error("Bot Telegram non configuré.");
    const res = await fetch(`${API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(70_000)]) : AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown; description?: string };
    if (!data.ok) throw new Error(`Telegram ${method} : ${data.description ?? `HTTP ${res.status}`}`);
    return data.result;
  }
}
