// Capture vidéo navigateur (canvas WebGL 3D ou écran/fenêtre via getDisplayMedia), aperçu et envoi dans tous les chats.
import { h, fill, modal, toast, fmtDur } from "./ui.js";
import { icon } from "./icons.js";

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)(\?|$|#)/i;

export function isVideoFile(fileOrPath) {
  if (!fileOrPath) return false;
  if (typeof fileOrPath === "string") return /^data:video\//i.test(fileOrPath) || VIDEO_EXT_RE.test(fileOrPath);
  if (fileOrPath.type && String(fileOrPath.type).startsWith("video/")) return true;
  return !!fileOrPath.name && VIDEO_EXT_RE.test(fileOrPath.name);
}

export function pickVideoMime() {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = [
    "video/mp4;codecs=avc1.42E01E",
    "video/mp4;codecs=avc1",
    "video/mp4",
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
  ];
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch { /* ignore */ }
  }
  return "";
}

function extFromMime(mime) {
  return /mp4/i.test(mime || "") ? "mp4" : "webm";
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

/**
 * Démarre un enregistrement vidéo sur un flux MediaStream (canvas.captureStream ou getDisplayMedia).
 * Retourne `{ stop(): Promise<File>, cancel(): void, onAutoStop(cb), startedAt, mimeType }`.
 */
export function startStreamRecording(stream, { prefix = "capture-video", maxMs = 25000, onStopStream } = {}) {
  if (typeof MediaRecorder === "undefined") {
    onStopStream?.();
    throw new Error("Enregistrement vidéo non supporté par ce navigateur.");
  }
  const mimeType = pickVideoMime();
  const options = mimeType ? { mimeType, videoBitsPerSecond: 3_000_000 } : { videoBitsPerSecond: 3_000_000 };
  const recorder = new MediaRecorder(stream, options);
  const actualMime = recorder.mimeType || mimeType || "video/webm";
  const chunks = [];
  const autoListeners = new Set();
  const startedAt = Date.now();
  let settled = false;
  let canceled = false;
  let maxTimer = 0;

  const stopTracks = () => {
    clearTimeout(maxTimer);
    try { onStopStream?.(); } catch { /* ignore */ }
    for (const tr of stream.getTracks()) {
      try { tr.stop(); } catch { /* ignore */ }
    }
  };

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  let resStop, rejStop;
  const donePromise = new Promise((res, rej) => { resStop = res; rejStop = rej; });

  recorder.onstop = () => {
    stopTracks();
    if (settled) return;
    settled = true;
    if (canceled) { resStop(null); return; }
    const blob = new Blob(chunks, { type: actualMime.split(";")[0] || "video/webm" });
    if (!blob.size) { rejStop(new Error("Vidéo vide enregistrée.")); return; }
    const ext = extFromMime(actualMime);
    const file = new File([blob], `${prefix}-${Date.now().toString(36)}.${ext}`, { type: blob.type || `video/${ext}` });
    resStop(file);
    for (const cb of autoListeners) cb(file);
  };

  recorder.onerror = (e) => {
    stopTracks();
    if (settled) return;
    settled = true;
    const err = e?.error || new Error("Erreur pendant l'enregistrement vidéo.");
    rejStop(err);
    for (const cb of autoListeners) cb(null, err);
  };

  for (const tr of stream.getVideoTracks()) {
    tr.addEventListener("ended", () => {
      if (recorder.state !== "inactive") {
        try { recorder.stop(); } catch { /* ignore */ }
      }
    });
  }

  maxTimer = setTimeout(() => {
    if (recorder.state !== "inactive") {
      try { recorder.stop(); } catch { /* ignore */ }
    }
  }, maxMs);

  recorder.start(250);

  return {
    startedAt,
    mimeType: actualMime,
    onAutoStop(cb) { autoListeners.add(cb); },
    stop() {
      if (recorder.state !== "inactive") {
        try { recorder.stop(); } catch { /* ignore */ }
      }
      return donePromise;
    },
    cancel() {
      canceled = true;
      if (recorder.state !== "inactive") {
        try { recorder.stop(); } catch { /* ignore */ }
      } else {
        stopTracks();
        if (!settled) { settled = true; resStop(null); }
      }
    },
  };
}

/** Lance une capture d'écran / fenêtre / onglet via getDisplayMedia (fallback universel hors vue 3D). */
export async function startScreenRecording({ fps = 24, maxMs = 25000 } = {}) {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error("Capture vidéo d'écran non disponible dans ce contexte navigateur.");
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: fps },
    audio: false,
  });
  return startStreamRecording(stream, { prefix: "capture-ecran", maxMs });
}

/** Modale de relecture d'une capture vidéo avant envoi ou téléchargement. */
export function reviewVideoCapture(file, { title = "Capture vidéo", action = "Joindre au message", allowDownload = true } = {}) {
  if (!file) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const url = URL.createObjectURL(file);
    const finish = (val) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(val);
    };
    const vid = h("video.vid-preview", {
      src: url,
      controls: true,
      autoplay: true,
      loop: true,
      muted: true,
      playsInline: true,
    });
    const meta = h("div.muted.small", `${file.name} · ${fmtBytes(file.size)}`);
    const body = h("div.vid-modal-body",
      vid,
      h("div.vid-modal-foot",
        meta,
        h("span.spacer"),
        allowDownload ? h("a.btn.small.ghost", { href: url, download: file.name }, icon("download", 13), "Télécharger") : null));

    const actions = [
      { label: "Annuler", onClick: (c) => { c(); finish(null); } },
      action ? { label: action, kind: "primary", onClick: (c) => { c(); finish(file); } } : null,
    ].filter(Boolean);

    modal({
      title,
      wide: true,
      body,
      onClose: () => finish(null),
      actions,
    });
  });
}

/**
 * Bouton réutilisable « Capture vidéo » :
 * - si `getCanvasRecorder?.()` retourne une visionneuse avec `.startRecording()`, filme directement la vue 3D (zéro popup navigateur) ;
 * - sinon propose de capturer une fenêtre / un onglet (`getDisplayMedia`).
 */
export function createVideoRecordButton({
  label = "Capture vidéo",
  title = "Enregistrer une courte vidéo (jusqu'à 20 s) et la joindre au message",
  getCanvasRecorder = null,
  onCaptured = null,
  actionLabel = "Joindre au message",
  allowDownload = true,
  maxMs = 20000,
  className = "btn.ghost.small.rec-btn",
} = {}) {
  let activeRec = null;
  let tickTimer = 0;

  const btn = h(`button.${className}`, { type: "button", title });

  function renderIdle() {
    clearInterval(tickTimer);
    btn.classList.remove("recording");
    fill(btn, icon("film", 13), h("span", label));
  }

  function renderRecording(startedAt) {
    btn.classList.add("recording");
    const update = () => {
      const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const mm = String(Math.floor(s / 60)).padStart(2, "0");
      const ss = String(s % 60).padStart(2, "0");
      fill(btn, h("i.rec-dot"), h("span.mono", `${mm}:${ss}`), h("span", "Arrêter"));
    };
    update();
    clearInterval(tickTimer);
    tickTimer = setInterval(update, 300);
  }

  async function finalize(file, err = null) {
    activeRec = null;
    renderIdle();
    if (err) { toast(err.message || "Échec capture vidéo", "error"); return; }
    if (!file) return;
    try {
      const chosen = await reviewVideoCapture(file, {
        title: "Aperçu de la capture vidéo",
        action: actionLabel,
        allowDownload,
      });
      if (chosen) await onCaptured?.(chosen);
    } catch (e) {
      toast(e.message, "error");
    }
  }

  btn.addEventListener("click", async () => {
    if (activeRec) {
      const rec = activeRec;
      activeRec = null;
      renderIdle();
      try {
        const file = await rec.stop();
        await finalize(file);
      } catch (e) {
        await finalize(null, e);
      }
      return;
    }

    try {
      const vw = getCanvasRecorder?.();
      if (vw && typeof vw.startRecording === "function") {
        activeRec = vw.startRecording({ maxMs });
      } else {
        activeRec = await startScreenRecording({ maxMs });
      }
      activeRec.onAutoStop((file, err) => {
        if (activeRec) void finalize(file, err);
      });
      renderRecording(activeRec.startedAt);
      toast(`Enregistrement vidéo démarré (${fmtDur(maxMs)} max) — reclique sur Arrêter pour terminer.`, "info");
    } catch (e) {
      activeRec = null;
      renderIdle();
      if (e?.name !== "NotAllowedError") toast(e.message || "Capture vidéo impossible", "error");
    }
  });

  renderIdle();

  return {
    el: btn,
    isRecording: () => !!activeRec,
    destroy() {
      clearInterval(tickTimer);
      if (activeRec) {
        try { activeRec.cancel(); } catch { /* ignore */ }
        activeRec = null;
      }
    },
  };
}
