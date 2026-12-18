import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
export const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
export const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".mkv"]);
export function isVideoPath(p: string): boolean {
  return VIDEO_EXTS.has(extname(p).toLowerCase());
}
export type MediaPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

function findBinary(name: string, envVar: string): string | null {
  const candidates = [
    process.env[envVar],
    join(homedir(), ".local", "bin", name),
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ].filter((x): x is string => !!x);
  for (const c of candidates) if (existsSync(c)) return c;
  const r = spawnSync("which", [name], { encoding: "utf8" });
  const p = r.status === 0 ? r.stdout.trim().split("\n")[0]?.trim() : "";
  return p && existsSync(p) ? p : null;
}

export function findFfmpeg(): string | null {
  return findBinary("ffmpeg", "FFMPEG_BIN");
}

export function findFfprobe(): string | null {
  return findBinary("ffprobe", "FFPROBE_BIN");
}

/** Encode une suite de frames (`frame_0001.jpg`, ...) en MP4 H.264 compatible navigateurs et Qwen vidéo. */
export async function encodeFramesToMp4(
  framesDir: string,
  outMp4: string,
  opts: { fps?: number; pattern?: string; crf?: number } = {},
): Promise<{ ok: boolean; bytes: number; error?: string }> {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) return { ok: false, bytes: 0, error: "ffmpeg introuvable sur le système" };
  const fps = Math.max(2, Math.min(30, Math.round(opts.fps ?? 10)));
  const crf = Math.max(18, Math.min(34, Math.round(opts.crf ?? 26)));
  const pattern = opts.pattern ?? "frame_%04d.jpg";
  mkdirSync(dirname(outMp4), { recursive: true });
  const res = spawnSync(
    ffmpeg,
    [
      "-y",
      "-framerate",
      String(fps),
      "-i",
      join(framesDir, pattern),
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-crf",
      String(crf),
      outMp4,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (res.status !== 0 || !existsSync(outMp4)) {
    return {
      ok: false,
      bytes: 0,
      error: `ffmpeg encodage échoué (code ${res.status ?? "?"}) : ${(res.stderr || res.stdout || "").slice(-300)}`,
    };
  }
  return { ok: true, bytes: statSync(outMp4).size };
}

/**
 * Extrait une planche contact PNG (grille 3×2 par défaut) depuis un `.mp4` via ffmpeg.
 * Sert de repli automatique lorsque le modèle du relecteur/valideur ne supporte pas `video_url`.
 */
export async function extractVideoContactSheet(
  mp4Path: string,
  outPng: string,
  opts: { cols?: number; rows?: number; tileWidth?: number } = {},
): Promise<string | null> {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg || !existsSync(mp4Path)) return null;
  const cols = Math.max(1, Math.min(5, opts.cols ?? 3));
  const rows = Math.max(1, Math.min(4, opts.rows ?? 2));
  const total = cols * rows;
  const tileWidth = Math.max(160, Math.min(640, opts.tileWidth ?? 360));

  let duration = 2;
  const ffprobe = findFfprobe();
  if (ffprobe) {
    const pr = spawnSync(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", mp4Path], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const d = Number(pr.stdout.trim());
    if (Number.isFinite(d) && d > 0.1) duration = d;
  }
  const sampleFps = Math.max(0.5, Math.min(30, total / Math.max(0.3, duration * 0.95)));
  mkdirSync(dirname(outPng), { recursive: true });
  const r = spawnSync(
    ffmpeg,
    [
      "-y",
      "-i",
      mp4Path,
      "-vf",
      `fps=${sampleFps.toFixed(3)},scale=${tileWidth}:-2,tile=${cols}x${rows}`,
      "-frames:v",
      "1",
      outPng,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  if (r.status === 0 && existsSync(outPng) && statSync(outPng).size > 0) return outPng;

  // Secours si la vidéo a trop peu de frames pour l'échantillonnage : prendre la 1ère frame.
  const r1 = spawnSync(ffmpeg, ["-y", "-i", mp4Path, "-frames:v", "1", outPng], { encoding: "utf8", timeout: 15_000 });
  return r1.status === 0 && existsSync(outPng) && statSync(outPng).size > 0 ? outPng : null;
}

/**
 * Transcode une vidéo (WebM, MOV, MKV ou MP4 trop lourd) en `.mp4` H.264 `yuv420p` + `faststart`.
 * Fait automatiquement une 2e passe plus compressée si le résultat dépasse `MAX_VIDEO_BYTES` (10 Mo).
 */
export async function transcodeVideoToMp4(
  inputPath: string,
  outMp4: string,
  opts: { maxWidth?: number; maxSeconds?: number; crf?: number } = {},
): Promise<{ ok: boolean; bytes: number; error?: string }> {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) return { ok: false, bytes: 0, error: "ffmpeg introuvable sur le système" };
  if (!existsSync(inputPath)) return { ok: false, bytes: 0, error: `Vidéo introuvable : ${inputPath}` };
  mkdirSync(dirname(outMp4), { recursive: true });

  const runPass = (maxWidth: number, crf: number) => {
    const vf = `scale='min(${Math.round(maxWidth)},iw)':-2,scale=trunc(iw/2)*2:trunc(ih/2)*2`;
    const args = ["-y"];
    if (opts.maxSeconds && opts.maxSeconds > 0) args.push("-t", String(opts.maxSeconds));
    args.push(
      "-i",
      inputPath,
      "-an",
      "-vf",
      vf,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-crf",
      String(crf),
      outMp4,
    );
    return spawnSync(ffmpeg, args, { encoding: "utf8", timeout: 90_000 });
  };

  let res = runPass(opts.maxWidth ?? 1280, opts.crf ?? 26);
  if (res.status === 0 && existsSync(outMp4) && statSync(outMp4).size > MAX_VIDEO_BYTES) {
    res = runPass(720, 31);
  }
  if (res.status !== 0 || !existsSync(outMp4) || statSync(outMp4).size === 0) {
    return {
      ok: false,
      bytes: 0,
      error: `ffmpeg transcodage échoué (code ${res.status ?? "?"}) : ${(res.stderr || res.stdout || "").slice(-300)}`,
    };
  }
  return { ok: true, bytes: statSync(outMp4).size };
}

/**
 * Construit les blocs média de sortie d'outil pour une vidéo (`.mp4`, `.webm`, `.mov`, …) :
 * - si `supportsVideo` : bloc `video/mp4` natif (transcodé/compressé à la volée vers `.mp4` ≤ 10 Mo si nécessaire),
 * - sinon : repli vers une planche contact 6 frames PNG.
 */
export async function buildVideoToolParts(
  videoPath: string,
  opts: { label: string; supportsVideo: boolean; fallbackPngPath?: string },
): Promise<MediaPart[]> {
  if (!existsSync(videoPath)) return [{ type: "text", text: `${opts.label} : vidéo introuvable (${videoPath}).` }];
  let mp4Path = videoPath;
  let size = statSync(videoPath).size;
  const isMp4 = extname(videoPath).toLowerCase() === ".mp4";

  if (opts.supportsVideo && (!isMp4 || size > MAX_VIDEO_BYTES)) {
    const cached = videoPath.replace(/\.[^.]+$/, "") + "_llm.mp4";
    const fresh = existsSync(cached) && statSync(cached).mtimeMs >= statSync(videoPath).mtimeMs && statSync(cached).size > 0;
    if (fresh) {
      mp4Path = cached;
      size = statSync(cached).size;
    } else {
      const tr = await transcodeVideoToMp4(videoPath, cached, { maxSeconds: 25 });
      if (tr.ok) {
        mp4Path = cached;
        size = tr.bytes;
      }
    }
  }

  if (opts.supportsVideo && extname(mp4Path).toLowerCase() === ".mp4" && size > 0 && size <= MAX_VIDEO_BYTES) {
    return [
      { type: "text", text: `${opts.label} (vidéo MP4 · ${Math.round(size / 1024)} Ko)` },
      { type: "image", data: readFileSync(mp4Path).toString("base64"), mimeType: "video/mp4" },
    ];
  }
  const sheetPath = opts.fallbackPngPath ?? videoPath.replace(/\.[^.]+$/, "") + "_sheet.png";
  const sheet = await extractVideoContactSheet(videoPath, sheetPath);
  if (sheet && existsSync(sheet)) {
    return [
      {
        type: "text",
        text: `${opts.label} (${opts.supportsVideo ? "trop volumineuse ou format non MP4 pour inline" : "modèle sans modalité vidéo"} → planche contact 6 instants ci-dessous)`,
      },
      { type: "image", data: readFileSync(sheet).toString("base64"), mimeType: "image/png" },
    ];
  }
  return [{ type: "text", text: `${opts.label} enregistrée (${videoPath}, ${Math.round(size / 1024)} Ko).` }];
}
