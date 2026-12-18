// Moteur géométrique et rendu vectoriel pur pour l'éditeur de captures annotées (sans dépendance DOM).

/** Convertit une coordonnée écran (canevas) en coordonnée image. */
export function screenToImage(sx, sy, view) {
  return [(sx - view.ox) / view.scale, (sy - view.oy) / view.scale];
}

/** Convertit une coordonnée image en coordonnée écran (canevas). */
export function imageToScreen(ix, iy, view) {
  return [view.ox + ix * view.scale, view.oy + iy * view.scale];
}

/** Calcule le cadrage initial pour centrer l'image dans la zone disponible. */
export function fitViewToStage(stageW, stageH, imgW, imgH, pad = 20) {
  if (stageW <= 0 || stageH <= 0 || imgW <= 0 || imgH <= 0) return { scale: 1, ox: 0, oy: 0 };
  const availW = Math.max(1, stageW - pad * 2);
  const availH = Math.max(1, stageH - pad * 2);
  const scale = Math.min(8, Math.max(0.1, Math.min(availW / imgW, availH / imgH)));
  return {
    scale,
    ox: (stageW - imgW * scale) / 2,
    oy: (stageH - imgH * scale) / 2,
  };
}

/** Zoome autour d'un point écran `(sx, sy)` en conservant le point image fixe sous le curseur. */
export function zoomAtPoint(view, sx, sy, factor, minScale = 0.15, maxScale = 12) {
  const [ix, iy] = screenToImage(sx, sy, view);
  const scale = Math.min(maxScale, Math.max(minScale, view.scale * factor));
  return {
    scale,
    ox: sx - ix * scale,
    oy: sy - iy * scale,
  };
}

/** Contraint un segment sur un multiple de 45° (maintien de Maj). */
export function constrainLine(x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len === 0) return [x2, y2];
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  return [x1 + Math.cos(angle) * len, y1 + Math.sin(angle) * len];
}

/** Contraint une zone en carré ou cercle parfait en conservant le quadrant. */
export function constrainSquare(x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const size = Math.max(Math.abs(dx), Math.abs(dy));
  const sx = dx < 0 ? -1 : 1;
  const sy = dy < 0 ? -1 : 1;
  return [x1 + sx * size, y1 + sy * size];
}

/** Prochain numéro libre de repère. */
export function nextBadgeNumber(items) {
  let max = 0;
  for (const it of items) {
    if (Number.isInteger(it?.num) && it.num > max) max = it.num;
  }
  return max + 1;
}

/** Formate la légende numérotée prête à être collée dans le message à l'agent. */
export function formatAgentLegend(items, { includeEmpty = true } = {}) {
  const sorted = items
    .filter((it) => Number.isInteger(it?.num) && it.num > 0)
    .sort((a, b) => a.num - b.num);
  if (!sorted.length) return "";
  const hasNote = sorted.some((it) => (it.note || "").trim().length > 0);
  if (hasNote) {
    return (
      "Repères sur la capture :\n" +
      sorted.map((it) => `${it.num}. ${(it.note || "").trim()}`.trimEnd()).join("\n")
    );
  }
  if (!includeEmpty) return "";
  return sorted.map((it) => `${it.num}. `).join("\n");
}

/** Copie profonde d'une liste d'annotations (pile Annuler/Rétablir). */
export function cloneItems(items) {
  return items.map((it) => (it.pts ? { ...it, pts: it.pts.map((p) => [p[0], p[1]]) } : { ...it }));
}

/** Rayon d'une pastille numérotée en pixels image. */
export function badgeRadius(baseW, widthMult = 1) {
  return Math.max(14, baseW / 62) * (0.85 + 0.15 * widthMult);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * vx + (py - y1) * vy) / len2));
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}

/** Teste si le point `(ix, iy)` (pixels image) touche une annotation donnée. */
export function hitTestItem(item, ix, iy, baseW, scale = 1) {
  const tol = Math.max(10 / Math.max(scale, 0.25), baseW / 180);
  if (item.num != null && (item.type === "rect" || item.type === "ellipse")) {
    const bx = Math.min(item.x1, item.x2);
    const by = Math.min(item.y1, item.y2);
    if (Math.hypot(ix - bx, iy - by) <= badgeRadius(baseW, item.widthMult) + tol * 0.5) return true;
  }
  switch (item.type) {
    case "pin": {
      if (Math.hypot(ix - item.x, iy - item.y) <= badgeRadius(baseW, item.widthMult) + tol) return true;
      if (item.tx != null && item.ty != null) {
        return distToSegment(ix, iy, item.x, item.y, item.tx, item.ty) <= tol;
      }
      return false;
    }
    case "rect": {
      const minX = Math.min(item.x1, item.x2) - tol;
      const maxX = Math.max(item.x1, item.x2) + tol;
      const minY = Math.min(item.y1, item.y2) - tol;
      const maxY = Math.max(item.y1, item.y2) + tol;
      return ix >= minX && ix <= maxX && iy >= minY && iy <= maxY;
    }
    case "ellipse": {
      const cx = (item.x1 + item.x2) / 2;
      const cy = (item.y1 + item.y2) / 2;
      const rx = Math.max(tol, Math.abs(item.x2 - item.x1) / 2);
      const ry = Math.max(tol, Math.abs(item.y2 - item.y1) / 2);
      return ((ix - cx) / rx) ** 2 + ((iy - cy) / ry) ** 2 <= 1.18;
    }
    case "line":
    case "arrow":
      return distToSegment(ix, iy, item.x1, item.y1, item.x2, item.y2) <= tol;
    case "pen": {
      const pts = item.pts;
      if (!pts?.length) return false;
      if (pts.length === 1) return Math.hypot(ix - pts[0][0], iy - pts[0][1]) <= tol;
      for (let i = 1; i < pts.length; i++) {
        if (distToSegment(ix, iy, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= tol) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

/** Renvoie l'annotation la plus haute touchée par `(ix, iy)`, ou `null`. */
export function hitTestItems(items, ix, iy, baseW, scale = 1) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (hitTestItem(items[i], ix, iy, baseW, scale)) return items[i];
  }
  return null;
}

/** Renvoie une copie de l'annotation déplacée de `(dx, dy)` en pixels image. */
export function moveItem(item, dx, dy) {
  if (item.type === "pen") {
    return { ...item, pts: item.pts.map(([x, y]) => [x + dx, y + dy]) };
  }
  if (item.type === "pin") {
    const moved = { ...item, x: item.x + dx, y: item.y + dy };
    if (item.tx != null && item.ty != null) {
      moved.tx = item.tx + dx;
      moved.ty = item.ty + dy;
    }
    return moved;
  }
  return { ...item, x1: item.x1 + dx, y1: item.y1 + dy, x2: item.x2 + dx, y2: item.y2 + dy };
}

/** Indique si une couleur hexadécimale est claire (contraste texte foncé). */
export function isLightColor(hex) {
  const clean = String(hex || "").replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  if (full.length !== 6) return false;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return false;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62;
}

function hexToRgba(hex, alpha) {
  const clean = String(hex || "").replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  if (full.length !== 6) return `rgba(255, 92, 119, ${alpha})`;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function drawArrowGeometry(ctx, x1, y1, x2, y2, lw, head) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len;
  const uy = dy / len;
  const actualHead = Math.min(head, len * 0.65);
  const bx = x2 - ux * actualHead;
  const by = y2 - uy * actualHead;
  const px = -uy * actualHead * 0.45;
  const py = ux * actualHead * 0.45;

  // Halo sombre dessous pour rester lisible sur tout fond
  ctx.save();
  ctx.strokeStyle = "rgba(12, 8, 10, 0.72)";
  ctx.fillStyle = "rgba(12, 8, 10, 0.72)";
  ctx.lineWidth = lw + 2.5;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(bx, by);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(bx + px, by + py);
  ctx.lineTo(bx - px, by - py);
  ctx.closePath();
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.restore();

  // Trait + pointe colorés
  ctx.lineWidth = lw;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(bx, by);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(bx + px, by + py);
  ctx.lineTo(bx - px, by - py);
  ctx.closePath();
  ctx.fill();
}

function drawBadge(ctx, cx, cy, num, color, r) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r + Math.max(1.5, r * 0.14), 0, Math.PI * 2);
  ctx.fillStyle = "rgba(12, 8, 10, 0.85)";
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();

  ctx.fillStyle = isLightColor(color) ? "#111111" : "#ffffff";
  ctx.font = `700 ${Math.round(r * 1.15)}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(num), cx, cy + r * 0.04);
  ctx.restore();
}

function itemBounds(item, baseW) {
  const r = badgeRadius(baseW, item.widthMult);
  switch (item.type) {
    case "pin": {
      const xs = [item.x - r, item.x + r];
      const ys = [item.y - r, item.y + r];
      if (item.tx != null && item.ty != null) {
        xs.push(item.tx);
        ys.push(item.ty);
      }
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    case "pen": {
      const xs = item.pts.map((p) => p[0]);
      const ys = item.pts.map((p) => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    default: {
      const minX = Math.min(item.x1, item.x2);
      const minY = Math.min(item.y1, item.y2);
      const maxX = Math.max(item.x1, item.x2);
      const maxY = Math.max(item.y1, item.y2);
      return [item.num != null ? Math.min(minX, minX - r) : minX, item.num != null ? Math.min(minY, minY - r) : minY, maxX, maxY];
    }
  }
}

/** Dessine une annotation sur un contexte 2D exprimé en pixels image. */
export function drawAnnotation(ctx, item, baseW, _baseH, { selected = false } = {}) {
  const color = item.color || "#ff5c77";
  const mult = item.widthMult || 1;
  const lw = Math.max(3, baseW / 260) * mult;
  const r = badgeRadius(baseW, mult);

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = color;
  ctx.fillStyle = color;

  if (item.type === "pen") {
    const pts = item.pts || [];
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], lw / 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (pts.length > 1) {
      const trace = () => {
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      };
      ctx.save();
      ctx.strokeStyle = "rgba(12, 8, 10, 0.72)";
      ctx.lineWidth = lw + 2.5;
      trace();
      ctx.stroke();
      ctx.restore();

      ctx.lineWidth = lw;
      trace();
      ctx.stroke();
    }
  } else if (item.type === "line") {
    ctx.save();
    ctx.strokeStyle = "rgba(12, 8, 10, 0.72)";
    ctx.lineWidth = lw + 2.5;
    ctx.beginPath();
    ctx.moveTo(item.x1, item.y1);
    ctx.lineTo(item.x2, item.y2);
    ctx.stroke();
    ctx.restore();

    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(item.x1, item.y1);
    ctx.lineTo(item.x2, item.y2);
    ctx.stroke();
  } else if (item.type === "arrow") {
    const head = Math.max(lw * 4.2, baseW / 65);
    drawArrowGeometry(ctx, item.x1, item.y1, item.x2, item.y2, lw, head);
  } else if (item.type === "rect") {
    const x = Math.min(item.x1, item.x2);
    const y = Math.min(item.y1, item.y2);
    const w = Math.abs(item.x2 - item.x1);
    const h = Math.abs(item.y2 - item.y1);
    ctx.fillStyle = hexToRgba(color, 0.16);
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.fill();

    ctx.save();
    ctx.strokeStyle = "rgba(12, 8, 10, 0.72)";
    ctx.lineWidth = lw + 2.5;
    ctx.stroke();
    ctx.restore();

    ctx.lineWidth = lw;
    ctx.stroke();
    if (item.num != null) drawBadge(ctx, x, y, item.num, color, r);
  } else if (item.type === "ellipse") {
    const cx = (item.x1 + item.x2) / 2;
    const cy = (item.y1 + item.y2) / 2;
    const rx = Math.max(1, Math.abs(item.x2 - item.x1) / 2);
    const ry = Math.max(1, Math.abs(item.y2 - item.y1) / 2);
    ctx.fillStyle = hexToRgba(color, 0.14);
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.strokeStyle = "rgba(12, 8, 10, 0.72)";
    ctx.lineWidth = lw + 2.5;
    ctx.stroke();
    ctx.restore();

    ctx.lineWidth = lw;
    ctx.stroke();
    if (item.num != null) {
      drawBadge(ctx, Math.min(item.x1, item.x2), Math.min(item.y1, item.y2), item.num, color, r);
    }
  } else if (item.type === "pin") {
    if (item.tx != null && item.ty != null) {
      const dx = item.tx - item.x;
      const dy = item.ty - item.y;
      const len = Math.hypot(dx, dy);
      if (len > r * 1.1) {
        const sx = item.x + (dx / len) * (r * 0.9);
        const sy = item.y + (dy / len) * (r * 0.9);
        const head = Math.max(lw * 4.2, baseW / 65);
        drawArrowGeometry(ctx, sx, sy, item.tx, item.ty, lw, head);
      }
    }
    drawBadge(ctx, item.x, item.y, item.num ?? 1, color, r);
  }

  if (selected) {
    const [bx1, by1, bx2, by2] = itemBounds(item, baseW);
    const pad = Math.max(6, baseW / 240);
    const rx = bx1 - pad;
    const ry = by1 - pad;
    const rw = bx2 - bx1 + pad * 2;
    const rh = by2 - by1 + pad * 2;
    ctx.save();
    ctx.lineWidth = Math.max(2, baseW / 420);
    ctx.strokeStyle = "#ffffff";
    ctx.setLineDash([Math.max(6, baseW / 180), Math.max(4, baseW / 240)]);
    ctx.beginPath();
    ctx.rect(rx, ry, rw, rh);
    ctx.stroke();
    ctx.strokeStyle = "#ff5c77";
    ctx.lineDashOffset = Math.max(5, baseW / 210);
    ctx.beginPath();
    ctx.rect(rx, ry, rw, rh);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}
