// Éditeur plein écran d'annotations pour captures 3D : zoom/pan, zones, traits, flèches, repères numérotés pour l'agent.
import { h, fill, modal, colorPicker } from "./ui.js";
import { icon } from "./icons.js";
import {
  screenToImage,
  fitViewToStage,
  zoomAtPoint,
  constrainLine,
  constrainSquare,
  nextBadgeNumber,
  formatAgentLegend,
  cloneItems,
  hitTestItems,
  moveItem,
  isLightColor,
  drawAnnotation,
} from "./annotator-core.js";

const COLORS = ["#ff5c77", "#ffd166", "#4cc9f0", "#52e58c", "#c77dff", "#ffffff", "#111111"];
const WIDTHS = [
  { label: "Fin", mult: 0.65 },
  { label: "Moyen", mult: 1 },
  { label: "Épais", mult: 1.65 },
];
const TOOLS = [
  { id: "hand", icon: "move", label: "Main", tip: "Déplacer la vue (H ou Espace)" },
  { id: "select", icon: "pointer", label: "Sélect.", tip: "Sélectionner / déplacer une annotation (V)" },
  { id: "pen", icon: "pen", label: "Dessin", tip: "Dessin à main levée (P / D)" },
  { id: "line", icon: "line", label: "Trait", tip: "Trait droit — Maj : 45° (L / T)" },
  { id: "arrow", icon: "arrow", label: "Flèche", tip: "Flèche — Maj : 45° (A / F)" },
  { id: "rect", icon: "square", label: "Zone", tip: "Zone rectangulaire — Maj : carré (R / Z)" },
  { id: "ellipse", icon: "circle", label: "Cercle", tip: "Zone elliptique — Maj : cercle (O / C)" },
  { id: "pin", icon: "hash", label: "Numéro", tip: "Repère numéroté pour l'agent — cliquer ou glisser pour flèche (N)" },
];

/**
 * Ouvre une capture (Blob PNG) dans un éditeur grand format pour l'annoter avant de la joindre.
 * Résout avec un `File` PNG (annoté ou non), ou `null` si l'humain annule.
 */
export function annotateCapture(blob, { title = "Capture de la vue", action = "Joindre au message", onNotes } = {}) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const canvas = h("canvas.annot-canvas");
    const ctx = canvas.getContext("2d");
    const base = new Image();

    let seq = 0;
    const uid = () => `a${++seq}`;

    let items = [];
    let undoStack = [];
    let redoStack = [];
    let tool = "pen";
    let color = COLORS[0];
    let widthMult = 1;
    let autoNumberZones = false;
    let selectedId = null;
    let sidebarOverride = null; // null = auto (ouvert si repères >= 1 ou outil Numéro)
    let includeLegend = true;

    let imgReady = false;
    let stageW = 0;
    let stageH = 0;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let view = { scale: 1, ox: 0, oy: 0 };
    let isFitted = true;

    let spaceDown = false;
    let panState = null; // { pid, sx, sy, ox, oy }
    let drawState = null; // { pid, mode, draft, snapshot, dragLastX, dragLastY, moved }
    let settled = false;

    const zoomLabel = h("button.btn.small.ghost.annot-zoom-pct", {
      type: "button", title: "Taille réelle (100 %)",
      onclick: () => setZoomTo(1),
    }, "100 %");
    const undoBtn = h("button.btn.small.ghost", {
      type: "button", title: "Annuler (Ctrl+Z)", disabled: true,
      onclick: () => undo(),
    }, icon("undo", 14), "Annuler");
    const redoBtn = h("button.btn.small.ghost", {
      type: "button", title: "Rétablir (Ctrl+Y)", disabled: true,
      onclick: () => redo(),
    }, icon("redo", 14));
    const delBtn = h("button.btn.small.ghost", {
      type: "button", title: "Supprimer la sélection (Suppr)", disabled: true,
      onclick: () => deleteSelected(),
    }, "Suppr.");
    const clearBtn = h("button.btn.small.ghost", {
      type: "button", title: "Effacer toutes les annotations", disabled: true,
      onclick: () => clearAll(),
    }, icon("trash", 14), "Tout effacer");

    const autoNumBtn = h("button.btn.small.ghost", {
      type: "button",
      title: "Numéroter automatiquement chaque nouvelle zone (rectangle / cercle)",
      onclick: () => {
        autoNumberZones = !autoNumberZones;
        autoNumBtn.classList.toggle("on", autoNumberZones);
      },
    }, icon("hash", 13), "Numéroter zones");

    const sidebarBtn = h("button.btn.small.ghost", {
      type: "button", title: "Afficher ou masquer la légende des repères pour l'agent",
      onclick: () => {
        sidebarOverride = !isSidebarVisible();
        syncUI();
      },
    }, "Repères (0)");

    const toolSeg = h("div.seg.annot-seg");
    const toolBtns = new Map();
    for (const t of TOOLS) {
      const btn = h("button", {
        type: "button", title: t.tip,
        onclick: () => setTool(t.id),
      }, icon(t.icon, 14), h("span.annot-btn-lbl", t.label));
      toolBtns.set(t.id, btn);
      toolSeg.append(btn);
    }

    const swatches = h("div.swatches", COLORS.map((c) => h("button.swatch" + (c === color ? ".on" : ""), {
      type: "button", title: `Couleur ${c}`, style: { background: c },
      onclick: () => applyColor(c),
    })));
    const customColorBtn = colorPicker({
      value: color,
      showHex: false,
      title: "Couleur personnalisée",
      onInput: (c) => applyColor(c),
      onChange: (c) => applyColor(c),
    });

    const widthSeg = h("div.seg.annot-seg");
    const widthBtns = new Map();
    for (const w of WIDTHS) {
      const btn = h("button", {
        type: "button", title: `Épaisseur ${w.label.toLowerCase()}`,
        onclick: () => applyWidth(w.mult),
      }, w.label);
      widthBtns.set(w.mult, btn);
      widthSeg.append(btn);
    }

    const toolbar = h("div.annot-toolbar",
      h("div.annot-group", toolSeg, autoNumBtn),
      h("div.annot-group", swatches, customColorBtn, widthSeg),
      h("div.annot-group",
        h("button.btn.small.ghost", { type: "button", title: "Zoom arrière (-)", onclick: () => stepZoom(1 / 1.25) }, icon("zoomout", 14)),
        zoomLabel,
        h("button.btn.small.ghost", { type: "button", title: "Zoom avant (+)", onclick: () => stepZoom(1.25) }, icon("zoomin", 14)),
        h("button.btn.small.ghost", { type: "button", title: "Ajuster à la fenêtre (0)", onclick: () => fitView() }, icon("frame", 14), "Ajuster")),
      h("span.spacer"),
      h("div.annot-group", undoBtn, redoBtn, delBtn, clearBtn, sidebarBtn));

    const hintEl = h("div.annot-hint", "Chargement…");
    const stage = h("div.annot-stage", canvas, hintEl);

    const legendList = h("div.annot-legend-list");
    const includeChk = h("input", {
      type: "checkbox", checked: true,
      onchange: () => { includeLegend = includeChk.checked; },
    });
    const sidebar = h("aside.annot-sidebar",
      h("div.annot-sidebar-head",
        h("strong", "Repères pour l'agent"),
        h("span.muted.small", "Décris chaque numéro")),
      legendList,
      h("label.annot-sidebar-foot", includeChk, h("span", "Insérer les repères dans le message")));

    const workspace = h("div.annot-workspace", stage, sidebar);
    const root = h("div.annot", toolbar, workspace);

    function numberedItems() {
      return items
        .filter((it) => Number.isInteger(it.num) && it.num > 0)
        .sort((a, b) => a.num - b.num);
    }

    function isSidebarVisible() {
      if (sidebarOverride !== null) return sidebarOverride;
      return tool === "pin" || numberedItems().length > 0;
    }

    function pushUndo(snapshot) {
      undoStack.push(snapshot);
      if (undoStack.length > 60) undoStack.shift();
      redoStack = [];
    }

    function undo() {
      if (!undoStack.length) return;
      redoStack.push(cloneItems(items));
      items = undoStack.pop();
      if (selectedId && !items.some((it) => it.id === selectedId)) selectedId = null;
      syncUI();
      redraw();
    }

    function redo() {
      if (!redoStack.length) return;
      undoStack.push(cloneItems(items));
      items = redoStack.pop();
      if (selectedId && !items.some((it) => it.id === selectedId)) selectedId = null;
      syncUI();
      redraw();
    }

    function deleteSelected() {
      if (!selectedId) return;
      pushUndo(cloneItems(items));
      items = items.filter((it) => it.id !== selectedId);
      selectedId = null;
      syncUI();
      redraw();
    }

    function clearAll() {
      if (!items.length) return;
      pushUndo(cloneItems(items));
      items = [];
      selectedId = null;
      syncUI();
      redraw();
    }

    function setTool(next) {
      tool = next;
      if (next !== "select") selectedId = null;
      if (next === "pin") sidebarOverride = null;
      syncUI();
      redraw();
    }

    function applyColor(c) {
      color = c;
      if (selectedId) {
        const idx = items.findIndex((it) => it.id === selectedId);
        if (idx >= 0 && items[idx].color !== c) {
          pushUndo(cloneItems(items));
          items[idx] = { ...items[idx], color: c };
        }
      }
      syncUI();
      redraw();
    }

    function applyWidth(mult) {
      widthMult = mult;
      if (selectedId) {
        const idx = items.findIndex((it) => it.id === selectedId);
        if (idx >= 0 && (items[idx].widthMult || 1) !== mult) {
          pushUndo(cloneItems(items));
          items[idx] = { ...items[idx], widthMult: mult };
        }
      }
      syncUI();
      redraw();
    }

    function syncCursor(hoveringItem = false) {
      let cur = "crosshair";
      if (panState) cur = "grabbing";
      else if (spaceDown || tool === "hand") cur = "grab";
      else if (tool === "select") cur = (drawState?.mode === "move" || hoveringItem) ? "move" : "default";
      canvas.dataset.cursor = cur;
    }

    function renderLegend() {
      const list = numberedItems();
      if (!list.length) {
        fill(legendList, h("p.muted.small.annot-legend-empty",
          "Clique avec l'outil « Numéro » ou active « Numéroter zones » pour placer des repères numérotés à expliquer à l'agent."));
        return;
      }
      fill(legendList, list.map((it) => {
        const badgeStyle = {
          background: it.color,
          color: isLightColor(it.color) ? "#111111" : "#ffffff",
        };
        const input = h("input", {
          type: "text",
          value: it.note || "",
          placeholder: `Note pour #${it.num}…`,
          dataset: { annotId: it.id },
          onfocus: () => {
            if (selectedId !== it.id) { selectedId = it.id; redraw(); }
          },
          oninput: (e) => {
            it.note = e.target.value;
          },
        });
        const del = h("button.icon-btn.annot-legend-del", {
          type: "button", title: `Supprimer le repère #${it.num}`,
          onclick: (e) => {
            e.stopPropagation();
            pushUndo(cloneItems(items));
            items = items.filter((x) => x.id !== it.id);
            if (selectedId === it.id) selectedId = null;
            syncUI();
            redraw();
          },
        }, icon("x", 13));
        return h("div.annot-legend-item" + (selectedId === it.id ? ".on" : ""), {
          onclick: (e) => {
            if (e.target === del || del.contains(e.target)) return;
            selectedId = it.id;
            redraw();
          },
        }, h("span.annot-legend-num", { style: badgeStyle }, String(it.num)), input, del);
      }));
    }

    function syncUI() {
      for (const [id, btn] of toolBtns) btn.classList.toggle("on", tool === id);
      const selItem = selectedId ? items.find((it) => it.id === selectedId) : null;
      const activeColor = selItem?.color || color;
      const activeMult = selItem?.widthMult || widthMult;
      [...swatches.children].forEach((b, i) => b.classList.toggle("on", COLORS[i] === activeColor));
      customColorBtn.setColor(activeColor);
      for (const [m, btn] of widthBtns) btn.classList.toggle("on", m === activeMult);

      undoBtn.disabled = !undoStack.length;
      redoBtn.disabled = !redoStack.length;
      delBtn.disabled = !selectedId;
      clearBtn.disabled = !items.length;

      const list = numberedItems();
      sidebarBtn.textContent = `Repères (${list.length})`;
      const showSide = isSidebarVisible();
      sidebarBtn.classList.toggle("on", showSide);
      sidebar.hidden = !showSide;
      if (showSide) renderLegend();

      zoomLabel.textContent = `${Math.round(view.scale * 100)} %`;
      syncCursor();
    }

    function fitView() {
      if (!imgReady || stageW <= 0 || stageH <= 0) return;
      view = fitViewToStage(stageW, stageH, base.naturalWidth, base.naturalHeight, 20);
      isFitted = true;
      zoomLabel.textContent = `${Math.round(view.scale * 100)} %`;
      redraw();
    }

    function stepZoom(factor, sx = stageW / 2, sy = stageH / 2) {
      if (!imgReady) return;
      view = zoomAtPoint(view, sx, sy, factor);
      isFitted = false;
      zoomLabel.textContent = `${Math.round(view.scale * 100)} %`;
      redraw();
    }

    function setZoomTo(targetScale) {
      if (!imgReady || stageW <= 0 || stageH <= 0) return;
      view = {
        scale: targetScale,
        ox: (stageW - base.naturalWidth * targetScale) / 2,
        oy: (stageH - base.naturalHeight * targetScale) / 2,
      };
      isFitted = false;
      zoomLabel.textContent = `${Math.round(view.scale * 100)} %`;
      redraw();
    }

    function redraw() {
      if (!ctx || stageW <= 0 || stageH <= 0) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "#0e0a0b";
      ctx.fillRect(0, 0, stageW, stageH);
      if (!imgReady) return;

      const iw = base.naturalWidth;
      const ih = base.naturalHeight;

      ctx.save();
      ctx.fillStyle = "#171112";
      ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
      ctx.lineWidth = 1;
      ctx.fillRect(view.ox, view.oy, iw * view.scale, ih * view.scale);
      ctx.strokeRect(view.ox - 0.5, view.oy - 0.5, iw * view.scale + 1, ih * view.scale + 1);
      ctx.restore();

      ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, dpr * view.ox, dpr * view.oy);
      ctx.drawImage(base, 0, 0);

      for (const it of items) {
        drawAnnotation(ctx, it, iw, ih, { selected: tool === "select" && it.id === selectedId });
      }
      if (drawState?.draft) {
        drawAnnotation(ctx, drawState.draft, iw, ih, { selected: false });
      }
    }

    function pointerImgCoords(e) {
      const r = canvas.getBoundingClientRect();
      const sx = e.clientX - r.left;
      const sy = e.clientY - r.top;
      return { sx, sy, img: screenToImage(sx, sy, view) };
    }

    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    canvas.addEventListener("wheel", (e) => {
      if (!imgReady) return;
      e.preventDefault();
      const r = canvas.getBoundingClientRect();
      const sx = e.clientX - r.left;
      const sy = e.clientY - r.top;
      stepZoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, sx, sy);
    }, { passive: false });

    canvas.addEventListener("pointerdown", (e) => {
      if (!imgReady) return;
      const { sx, sy, img: [ix, iy] } = pointerImgCoords(e);

      if (e.button === 1 || e.button === 2 || tool === "hand" || spaceDown) {
        e.preventDefault();
        panState = { pid: e.pointerId, sx, sy, ox: view.ox, oy: view.oy };
        canvas.setPointerCapture(e.pointerId);
        syncCursor();
        return;
      }
      if (e.button !== 0) return;

      canvas.setPointerCapture(e.pointerId);

      if (tool === "select") {
        const hit = hitTestItems(items, ix, iy, base.naturalWidth, view.scale);
        selectedId = hit ? hit.id : null;
        if (hit) {
          drawState = {
            pid: e.pointerId, mode: "move",
            snapshot: cloneItems(items), dragLastX: ix, dragLastY: iy, moved: false,
          };
        }
        syncUI();
        redraw();
        return;
      }

      const snapshot = cloneItems(items);
      if (tool === "pen") {
        drawState = {
          pid: e.pointerId, mode: "pen", snapshot,
          draft: { id: uid(), type: "pen", color, widthMult, pts: [[ix, iy]] },
        };
      } else if (tool === "line" || tool === "arrow") {
        drawState = {
          pid: e.pointerId, mode: tool, snapshot,
          draft: { id: uid(), type: tool, color, widthMult, x1: ix, y1: iy, x2: ix, y2: iy },
        };
      } else if (tool === "rect" || tool === "ellipse") {
        drawState = {
          pid: e.pointerId, mode: tool, snapshot,
          draft: { id: uid(), type: tool, color, widthMult, x1: ix, y1: iy, x2: ix, y2: iy, num: null, note: "" },
        };
      } else if (tool === "pin") {
        drawState = {
          pid: e.pointerId, mode: "pin", snapshot,
          draft: { id: uid(), type: "pin", color, widthMult, num: nextBadgeNumber(items), note: "", x: ix, y: iy, tx: null, ty: null },
        };
      }
      redraw();
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!imgReady) return;
      const { sx, sy, img: [ix, iy] } = pointerImgCoords(e);

      if (panState && panState.pid === e.pointerId) {
        view = { ...view, ox: panState.ox + (sx - panState.sx), oy: panState.oy + (sy - panState.sy) };
        isFitted = false;
        redraw();
        return;
      }

      if (!drawState || drawState.pid !== e.pointerId) {
        if (tool === "select") {
          const hit = hitTestItems(items, ix, iy, base.naturalWidth, view.scale);
          syncCursor(!!hit);
        }
        return;
      }

      if (drawState.mode === "move") {
        const dx = ix - drawState.dragLastX;
        const dy = iy - drawState.dragLastY;
        if (!drawState.moved && Math.hypot(dx, dy) < 0.5) return;
        drawState.moved = true;
        drawState.dragLastX = ix;
        drawState.dragLastY = iy;
        items = items.map((it) => (it.id === selectedId ? moveItem(it, dx, dy) : it));
        redraw();
        return;
      }

      const d = drawState.draft;
      if (drawState.mode === "pen") {
        const last = d.pts[d.pts.length - 1];
        if (Math.hypot(ix - last[0], iy - last[1]) >= 1.5) d.pts.push([ix, iy]);
      } else if (drawState.mode === "line" || drawState.mode === "arrow") {
        const [nx, ny] = e.shiftKey ? constrainLine(d.x1, d.y1, ix, iy) : [ix, iy];
        d.x2 = nx;
        d.y2 = ny;
      } else if (drawState.mode === "rect" || drawState.mode === "ellipse") {
        const [nx, ny] = e.shiftKey ? constrainSquare(d.x1, d.y1, ix, iy) : [ix, iy];
        d.x2 = nx;
        d.y2 = ny;
      } else if (drawState.mode === "pin") {
        if (Math.hypot(ix - d.x, iy - d.y) > 12) {
          const [nx, ny] = e.shiftKey ? constrainLine(d.x, d.y, ix, iy) : [ix, iy];
          d.tx = nx;
          d.ty = ny;
        } else {
          d.tx = null;
          d.ty = null;
        }
      }
      redraw();
    });

    const endPointer = (e) => {
      if (panState && panState.pid === e.pointerId) {
        panState = null;
        try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        syncCursor();
        return;
      }
      if (!drawState || drawState.pid !== e.pointerId) return;
      const st = drawState;
      drawState = null;
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }

      if (st.mode === "move") {
        if (st.moved) pushUndo(st.snapshot);
        syncUI();
        redraw();
        return;
      }

      const d = st.draft;
      let accept = true;
      if (st.mode === "line" || st.mode === "arrow" || st.mode === "rect" || st.mode === "ellipse") {
        if (Math.hypot(d.x2 - d.x1, d.y2 - d.y1) < 4) accept = false;
      }
      if (accept) {
        if ((st.mode === "rect" || st.mode === "ellipse") && autoNumberZones) {
          d.num = nextBadgeNumber(items);
          sidebarOverride = null;
        }
        if (st.mode === "pin") {
          selectedId = d.id;
          sidebarOverride = null;
        }
        pushUndo(st.snapshot);
        items.push(d);
      }
      syncUI();
      redraw();
    };

    canvas.addEventListener("pointerup", endPointer);
    canvas.addEventListener("pointercancel", endPointer);

    canvas.addEventListener("dblclick", (e) => {
      if (!imgReady || tool !== "select") return;
      const { img: [ix, iy] } = pointerImgCoords(e);
      const hit = hitTestItems(items, ix, iy, base.naturalWidth, view.scale);
      if (!hit || hit.num == null) return;
      selectedId = hit.id;
      sidebarOverride = true;
      syncUI();
      redraw();
      const inp = sidebar.querySelector(`input[data-annot-id="${hit.id}"]`);
      inp?.focus();
    });

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      stageW = Math.max(1, Math.floor(rect.width));
      stageH = Math.max(1, Math.floor(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(stageW * dpr);
      canvas.height = Math.round(stageH * dpr);
      if (imgReady && isFitted) fitView();
      else redraw();
    });
    ro.observe(stage);

    base.onload = () => {
      imgReady = true;
      hintEl.textContent = `${base.naturalWidth} × ${base.naturalHeight} px · Molette : zoom · Espace + glisser : déplacer · Maj : contraindre`;
      fitView();
    };
    base.src = url;

    const isTextInput = (el) => el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);

    const onKeyDown = (e) => {
      if (isTextInput(e.target)) return;
      const k = e.key.toLowerCase();
      if (e.code === "Space") {
        e.preventDefault();
        if (!spaceDown) { spaceDown = true; syncCursor(); }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (k === "z" && e.shiftKey) { e.preventDefault(); redo(); return; }
        if (k === "z") { e.preventDefault(); undo(); return; }
        if (k === "y") { e.preventDefault(); redo(); return; }
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (k === "delete" || k === "backspace") {
        if (selectedId) { e.preventDefault(); deleteSelected(); }
      } else if (k === "h") setTool("hand");
      else if (k === "v") setTool("select");
      else if (k === "p" || k === "d") setTool("pen");
      else if (k === "l" || k === "t") setTool("line");
      else if (k === "a" || k === "f") setTool("arrow");
      else if (k === "r" || k === "z") setTool("rect");
      else if (k === "o" || k === "c") setTool("ellipse");
      else if (k === "n") setTool("pin");
      else if (e.key === "+" || e.key === "=") { e.preventDefault(); stepZoom(1.25); }
      else if (e.key === "-") { e.preventDefault(); stepZoom(1 / 1.25); }
      else if (k === "0") { e.preventDefault(); fitView(); }
    };
    const onKeyUp = (e) => {
      if (e.code === "Space" && spaceDown) {
        spaceDown = false;
        syncCursor();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);

    const cleanup = () => {
      ro.disconnect();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      URL.revokeObjectURL(url);
    };

    const settle = (file) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(file);
    };

    syncUI();

    modal({
      title,
      full: true,
      onEscape: () => {
        if (drawState) {
          drawState = null;
          redraw();
          return true;
        }
        if (selectedId) {
          selectedId = null;
          syncUI();
          redraw();
          return true;
        }
        return false;
      },
      onClose: () => settle(null),
      body: root,
      actions: [
        { label: "Annuler", onClick: (close) => close() },
        {
          label: action,
          kind: "primary",
          onClick: (close) => {
            if (!imgReady) { close(); return; }
            const out = document.createElement("canvas");
            out.width = base.naturalWidth;
            out.height = base.naturalHeight;
            const octx = out.getContext("2d");
            octx.drawImage(base, 0, 0);
            for (const it of items) {
              drawAnnotation(octx, it, out.width, out.height, { selected: false });
            }
            const legend = includeLegend ? formatAgentLegend(items, { includeEmpty: true }) : "";
            out.toBlob((b) => {
              if (b && legend) onNotes?.(legend);
              settle(b ? new File([b], `vue-${Date.now().toString(36)}.png`, { type: "image/png" }) : null);
              close();
            }, "image/png");
          },
        },
      ],
    });
  });
}
