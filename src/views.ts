// Vue simplifiée d'une conversation d'agent pour la web UI (voir API.md, ConversationView).
// On part de la vue structurelle de pi-durable : une fenêtre d'entrées (pi.user, pi.assistant, pi.tool-result…)
// et les documents intégrés (pi.live pour la génération en cours, pi.usage pour les jetons).
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { Conversation } from "@earendil-works/pi-durable";
import type { AgentInfo } from "./state.ts";

export interface ConversationMessage {
  at: number;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  thinking?: string;
  error?: string;
  stopReason?: string;
  toolCalls?: { id: string; name: string; args: string }[];
  videos?: string[];
  tool?: { callId: string; name: string; isError: boolean; images?: string[]; videos?: string[] };
}

export interface ConversationViewDto {
  conversationId: number;
  role: AgentInfo["role"];
  title: string;
  busy: boolean;
  messages: ConversationMessage[];
  live: { text: string; thinking: string; tools: { name: string; args: string; output: string }[] } | null;
  usage: { input: number; output: number };
}

type Part = { type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown; data?: string; mimeType?: string };
type Msg = { role?: string; content?: string | Part[]; timestamp?: number; toolCallId?: string; toolName?: string; isError?: boolean; errorMessage?: string; stopReason?: string };
type RawView = { entries: readonly { id: number; kind: string; model?: readonly unknown[] }[]; docs: Readonly<Record<string, unknown>> };

const MAX_TEXT = 20_000;
const MAX_IMAGE = 3_000_000; // au-delà, l'image n'est pas renvoyée inline
const MAX_VIDEO = 14_000_000; // ~10 Mo en base64

const cut = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} caractères coupés)` : s);
const json = (v: unknown) => {
  try {
    return cut(typeof v === "string" ? v : JSON.stringify(v, null, 1), 4000);
  } catch {
    return String(v);
  }
};

function parts(c: Msg["content"]): Part[] {
  if (typeof c === "string") return [{ type: "text", text: c }];
  return Array.isArray(c) ? c : [];
}

function convert(entry: RawView["entries"][number]): ConversationMessage[] {
  const out: ConversationMessage[] = [];
  for (const raw of entry.model ?? []) {
    const m = raw as Msg;
    const at = m.timestamp ?? 0;
    const ps = parts(m.content);
    const text = ps.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n");
    switch (m.role) {
      case "user": {
        const userVideos = ps
          .filter((p) => p.type === "image" && p.mimeType?.startsWith("video/") && p.data && p.data.length < MAX_VIDEO)
          .map((p) => `data:${p.mimeType};base64,${p.data}`);
        const hasImg = ps.some((p) => p.type === "image" && !p.mimeType?.startsWith("video/"));
        out.push({
          at,
          role: "user",
          text: cut(text) + (hasImg ? "\n\n*(image jointe)*" : "") + (userVideos.length ? `\n\n*(${userVideos.length} vidéo(s) jointe(s))*` : ""),
          ...(userVideos.length ? { videos: userVideos } : {}),
        });
        break;
      }
      case "assistant": {
        const thinking = ps.filter((p) => p.type === "thinking").map((p) => p.thinking ?? "").join("\n");
        const calls = ps.filter((p) => p.type === "toolCall").map((p) => ({ id: p.id ?? "", name: p.name ?? "?", args: json(p.arguments ?? {}) }));
        const error = m.errorMessage || (m.stopReason === "error" ? "Erreur du modèle (réponse interrompue)" : undefined);
        out.push({
          at, role: "assistant", text: cut(text),
          ...(thinking ? { thinking: cut(thinking) } : {}),
          ...(calls.length ? { toolCalls: calls } : {}),
          ...(error ? { error: cut(error, 2000) } : {}),
          ...(m.stopReason ? { stopReason: m.stopReason } : {}),
        });
        break;
      }
      case "toolResult": {
        const images = ps
          .filter((p) => p.type === "image" && !p.mimeType?.startsWith("video/") && p.data && p.data.length < MAX_IMAGE)
          .map((p) => `data:${p.mimeType ?? "image/png"};base64,${p.data}`);
        const videos = ps
          .filter((p) => p.type === "image" && p.mimeType?.startsWith("video/") && p.data && p.data.length < MAX_VIDEO)
          .map((p) => `data:${p.mimeType};base64,${p.data}`);
        out.push({
          at,
          role: "tool",
          text: cut(text, 8000),
          tool: {
            callId: m.toolCallId ?? "",
            name: m.toolName ?? "?",
            isError: !!m.isError,
            ...(images.length ? { images } : {}),
            ...(videos.length ? { videos } : {}),
          },
        });
        break;
      }
      case "system": {
        // Les entrées système positionnelles n'ont pas de contenu ; on ne montre que celles qui en ont.
        if (text.trim()) out.push({ at, role: "system", text: cut(text, 4000) });
        break;
      }
    }
  }
  return out;
}

type Live = {
  run?: unknown;
  generation?: { message?: Msg; retry?: { error: string; at: number } };
  tools?: { name: string; callId: string; status: string; output?: string }[];
};

function liveOf(doc: unknown, entries: ConversationMessage[]): ConversationViewDto["live"] {
  const live = doc as Live | undefined;
  if (!live?.run) return null;
  const ps = parts(live.generation?.message?.content);
  const text = ps.filter((p) => p.type === "text").map((p) => p.text ?? "").join("");
  const thinking = ps.filter((p) => p.type === "thinking").map((p) => p.thinking ?? "").join("");
  const calls = new Map<string, string>();
  for (const m of entries) for (const c of m.toolCalls ?? []) calls.set(c.id, c.args);
  const tools = (live.tools ?? []).map((s) => ({ name: s.name, args: calls.get(s.callId) ?? "", output: cut(s.output ?? "", 6000) }));
  const retry = live.generation?.retry ? `\n\n*(nouvel essai prévu : ${live.generation.retry.error})*` : "";
  return { text: cut(text) + retry, thinking: cut(thinking.slice(-6000)), tools };
}

export function sumUsage(doc: unknown): { input: number; output: number } {
  const total = { input: 0, output: 0 };
  const models = (doc as { models?: Record<string, { input?: number; output?: number; cacheRead?: number }> } | undefined)?.models ?? {};
  for (const u of Object.values(models)) {
    total.input += (u.input ?? 0) + (u.cacheRead ?? 0);
    total.output += u.output ?? 0;
  }
  return total;
}

export function toDto(cid: number, info: AgentInfo | undefined, view: RawView): ConversationViewDto {
  let resetIdx = -1;
  for (let i = view.entries.length - 1; i >= 0; i--) {
    if (view.entries[i]?.kind === "pi.reset") { resetIdx = i; break; }
  }
  const visibleEntries = resetIdx >= 0 ? view.entries.slice(resetIdx + 1) : view.entries;
  const messages = visibleEntries.flatMap(convert);
  return {
    conversationId: cid,
    role: info?.role ?? "ouvrier",
    title: info?.title ?? `conversation ${cid}`,
    busy: !!(view.docs["pi.live"] as Live | undefined)?.run,
    messages,
    live: liveOf(view.docs["pi.live"], messages),
    usage: sumUsage(view.docs["pi.usage"]),
  };
}

/** Lecture ponctuelle : les 200 dernières entrées. */
export async function readView(conv: Conversation, cid: number, info: AgentInfo | undefined): Promise<ConversationViewDto> {
  const w = await conv.watch(ctx, { min: 200, max: 400 });
  try {
    return toDto(cid, info, w.value as unknown as RawView);
  } finally {
    await w.stop();
  }
}

/** Abonnement : appelle `send` à chaque changement, au plus toutes les `throttleMs`. Renvoie la fonction d'arrêt. */
export async function watchView(
  conv: Conversation,
  cid: number,
  info: AgentInfo | undefined,
  send: (v: ConversationViewDto) => void,
  throttleMs = 300,
): Promise<() => Promise<void>> {
  const w: WatchHandle<unknown> = await conv.watch(ctx, { min: 200, max: 400 });
  let last = 0;
  let pending: unknown = null;
  let timer: NodeJS.Timeout | undefined;
  const flush = () => {
    timer = undefined;
    last = Date.now();
    if (pending) send(toDto(cid, info, pending as RawView));
    pending = null;
  };
  send(toDto(cid, info, w.value as RawView));
  w.start(async (call) => {
    if (call.kind !== "value") return;
    pending = call.value;
    const wait = throttleMs - (Date.now() - last);
    if (wait <= 0) flush();
    else timer ??= setTimeout(flush, wait);
  });
  return async () => {
    clearTimeout(timer);
    await w.stop();
  };
}
