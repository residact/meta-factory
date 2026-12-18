export interface ViewState {
  scale: number;
  ox: number;
  oy: number;
}

export type AnnotationType = "pen" | "line" | "arrow" | "rect" | "ellipse" | "pin";

export interface AnnotationItem {
  id?: string;
  type: AnnotationType;
  color: string;
  widthMult?: number;
  num?: number | null;
  note?: string;
  pts?: [number, number][];
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  x?: number;
  y?: number;
  tx?: number | null;
  ty?: number | null;
}

export function screenToImage(sx: number, sy: number, view: ViewState): [number, number];
export function imageToScreen(ix: number, iy: number, view: ViewState): [number, number];
export function fitViewToStage(stageW: number, stageH: number, imgW: number, imgH: number, pad?: number): ViewState;
export function zoomAtPoint(view: ViewState, sx: number, sy: number, factor: number, minScale?: number, maxScale?: number): ViewState;
export function constrainLine(x1: number, y1: number, x2: number, y2: number): [number, number];
export function constrainSquare(x1: number, y1: number, x2: number, y2: number): [number, number];
export function nextBadgeNumber(items: AnnotationItem[]): number;
export function formatAgentLegend(items: AnnotationItem[], opts?: { includeEmpty?: boolean }): string;
export function cloneItems(items: AnnotationItem[]): AnnotationItem[];
export function badgeRadius(baseW: number, widthMult?: number): number;
export function hitTestItem(item: AnnotationItem, ix: number, iy: number, baseW: number, scale?: number): boolean;
export function hitTestItems(items: AnnotationItem[], ix: number, iy: number, baseW: number, scale?: number): AnnotationItem | null;
export function moveItem(item: AnnotationItem, dx: number, dy: number): AnnotationItem;
export function isLightColor(hex: string): boolean;
export function drawAnnotation(ctx: unknown, item: AnnotationItem, baseW: number, baseH: number, opts?: { selected?: boolean }): void;
