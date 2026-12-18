// Pièces jointes images et vidéos : bouton 📎, bouton 🎥 capture vidéo, glisser-déposer, Ctrl+V.
// Par défaut un média est une pièce jointe de retour (rangée hors git, oubliée après 30 jours).
// Le bouton 📦 d'une vignette en fait un asset du projet (assets_utilisateur/, commité).
import { api, fileUrl } from "./api.js";
import { h, fill, toast, lightbox } from "./ui.js";
import { createVideoRecordButton, isVideoFile } from "./media-capture.js";

const isMediaFile = (f) => !!f && (String(f.type || "").startsWith("image/") || isVideoFile(f));

/** `kind` : forme donnée à un média ajouté (« piece » : pièce jointe, « asset » : fichier du projet, ex. référence d'atelier). */
export function imageAttacher(prefix, { kind: defaultKind = "piece", allowVideoCapture = true, getCanvasRecorder = null, recordLabel = "Capture vidéo" } = {}) {
  const items = []; // { path, file, kind, isVideo }
  const input = h("input", { type: "file", accept: "image/*,video/*", multiple: true, hidden: true,
    onchange: (e) => { add([...e.target.files]); e.target.value = ""; } });
  const thumbs = h("div.ts-shots");
  const button = h("button.btn.ghost", { type: "button", title: "Joindre une image ou une vidéo (glisser-déposer ou Ctrl+V)", onclick: () => input.click() }, "📎");
  const rec = allowVideoCapture
    ? createVideoRecordButton({
        label: recordLabel,
        getCanvasRecorder,
        onCaptured: (file) => add([file]),
      })
    : null;

  function render() {
    fill(thumbs, items.map((it, i) => {
      const url = fileUrl(it.path);
      const preview = it.isVideo
        ? h("span.ts-shot-vidwrap", { onclick: () => lightbox(url), title: `${it.path} — cliquer pour lire` },
            h("video.ts-shot-vid", { src: url, muted: true, loop: true, playsInline: true, preload: "metadata" }),
            h("span.ts-shot-play", "▶"))
        : h("img", { src: url, alt: it.path.split("/").pop(), title: it.path, onclick: () => lightbox(url) });
      return h("span.ts-shot" + (it.kind === "asset" ? ".asset" : ""),
        preview,
        h("button.ts-kind", {
          type: "button",
          title: it.kind === "asset" ? "Asset du projet (gardé dans le dépôt). Cliquer : simple pièce jointe" : "Pièce jointe (hors dépôt). Cliquer : c'est un asset du projet à garder",
          onclick: () => toggle(i),
        }, it.kind === "asset" ? "📦 asset" : "📎"),
        h("button.chip-x", { type: "button", title: "Retirer", onclick: () => { items.splice(i, 1); render(); } }, "×"));
    }));
    thumbs.hidden = !items.length;
  }

  async function add(files) {
    const media = files.filter(isMediaFile);
    if (!media.length) { if (files.length) toast("Seules les images et vidéos sont acceptées", "error"); return; }
    for (const f of media) {
      try {
        const isVid = isVideoFile(f);
        const defExt = isVid ? "mp4" : "png";
        const ext = (f.name.match(/\.(\w+)$/)?.[1] || f.type.split("/")[1] || defExt).toLowerCase().replace("jpeg", "jpg").split(";")[0];
        const file = new File([f], `${prefix}-${Date.now().toString(36)}.${ext}`, { type: f.type || (isVid ? `video/${ext}` : `image/${ext}`) });
        const { path } = await api.upload(file, defaultKind);
        items.push({ path, file, kind: defaultKind, isVideo: isVid || isVideoFile(path) });
      } catch (err) {
        toast(`Média non envoyé : ${err.message}`, "error");
      }
    }
    render();
  }

  /** Pièce jointe ⇄ asset du projet : renvoie le fichier sous l'autre forme (l'ancienne copie de pièce jointe expire seule). */
  async function toggle(i) {
    const it = items[i];
    const kind = it.kind === "asset" ? "piece" : "asset";
    try {
      const { path } = await api.upload(it.file, kind);
      items[i] = { ...it, path, kind };
      if (kind === "asset") toast(`Gardé comme asset du projet : ${path}`, "ok");
    } catch (err) {
      toast(err.message, "error");
    }
    render();
  }

  /** Branche le collage et le glisser-déposer sur une zone (le champ de texte, le compositeur…). */
  function bind(zone) {
    zone.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.some(isMediaFile)) { e.preventDefault(); add(files); }
    });
    zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("over"); });
    zone.addEventListener("dragleave", () => zone.classList.remove("over"));
    zone.addEventListener("drop", (e) => { e.preventDefault(); zone.classList.remove("over"); add([...e.dataTransfer.files]); });
  }

  render();
  return {
    button: h("span", input, button),
    recordButton: rec?.el || null,
    thumbs, bind,
    /** Ajoute des fichiers (ex. capture de la visionneuse) comme s'ils étaient collés. */
    add: (files) => add(files),
    paths: () => items.map((x) => x.path),
    assets: () => items.filter((x) => x.kind === "asset").map((x) => x.path),
    clear: () => { items.length = 0; render(); },
    destroy: () => { rec?.destroy(); },
  };
}
