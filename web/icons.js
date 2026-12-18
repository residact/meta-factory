// Icônes au trait (24×24, style « lucide »), créées en DOM : aucune ressource externe.
const NS = "http://www.w3.org/2000/svg";

const P = (d) => ["path", { d }];
const ICONS = {
  chevron: [P("m9 18 6-6-6-6")],
  "chevron-left": [P("m15 18-6-6 6-6")],
  tree: [P("M21 12h-8"), P("M21 6H8"), P("M21 18h-8"), P("M3 6v4c0 1.1.9 2 2 2h3"), P("M3 10v6c0 1.1.9 2 2 2h3")],
  kanban: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }], P("M8 7v7"), P("M12 7v4"), P("M16 7v9")],
  pen: [P("M12 20h9"), P("M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z")],
  activity: [P("M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2")],
  chat: [P("M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z")],
  users: [P("M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"), ["circle", { cx: 9, cy: 7, r: 4 }], P("M22 21v-2a4 4 0 0 0-3-3.87"), P("M16 3.13a4 4 0 0 1 0 7.75")],
  play: [["polygon", { points: "6 3 20 12 6 21 6 3" }]],
  lock: [["rect", { x: 3, y: 11, width: 18, height: 11, rx: 2 }], P("M7 11V7a5 5 0 0 1 10 0v4")],
  plus: [P("M5 12h14"), P("M12 5v14")],
  search: [["circle", { cx: 11, cy: 11, r: 8 }], P("m21 21-4.3-4.3")],
  collapse: [P("m7 20 5-5 5 5"), P("m7 4 5 5 5-5")],
  expand: [P("m7 15 5 5 5-5"), P("m7 9 5-5 5 5")],
  flag: [P("M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"), P("M4 22v-7")],
  game: [P("M6 12h4"), P("M8 10v4"), P("M15 13h.01"), P("M18 11h.01"), ["rect", { x: 2, y: 6, width: 20, height: 12, rx: 2 }]],
  layers: [P("M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"),
    P("m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"), P("m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65")],
  cycle: [P("M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"), P("M21 3v5h-5"), P("M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"), P("M8 16H3v5")],
  cpu: [["rect", { x: 4, y: 4, width: 16, height: 16, rx: 2 }], ["rect", { x: 9, y: 9, width: 6, height: 6, rx: 1 }],
    P("M15 2v2"), P("M15 20v2"), P("M2 15h2"), P("M2 9h2"), P("M20 15h2"), P("M20 9h2"), P("M9 2v2"), P("M9 20v2")],
  server: [["rect", { x: 2, y: 2, width: 20, height: 8, rx: 2 }], ["rect", { x: 2, y: 14, width: 20, height: 8, rx: 2 }], P("M6 6h.01"), P("M6 18h.01")],
  save: [P("M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"),
    P("M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"), P("M7 3v4a1 1 0 0 0 1 1h7")],
  sparkles: [P("M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z")],
  x: [P("M18 6 6 18"), P("m6 6 12 12")],
  inbox: [P("M22 12h-6l-2 3h-4l-2-3H2"), P("M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z")],
  check: [P("M20 6 9 17l-5-5")],
  clock: [["circle", { cx: 12, cy: 12, r: 10 }], P("M12 6v6l4 2")],
  alert: [P("m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"), P("M12 9v4"), P("M12 17h.01")],
  send2: [P("m22 2-7 20-4-9-9-4Z"), P("M22 2 11 13")],
  ticket: [P("M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"), P("M13 5v2"), P("M13 17v2"), P("M13 11v2")],
  box: [P("M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"), P("m3.3 7 8.7 5 8.7-5"), P("M12 22V12")],
  image: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }], ["circle", { cx: 9, cy: 9, r: 2 }], P("m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21")],
  music: [P("M9 18V5l12-2v13"), ["circle", { cx: 6, cy: 18, r: 3 }], ["circle", { cx: 18, cy: 16, r: 3 }]],
  file: [P("M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"), P("M14 2v4a2 2 0 0 0 2 2h4")],
  code: [P("m16 18 6-6-6-6"), P("m8 6-6 6 6 6")],
  palette: [["circle", { cx: 13.5, cy: 6.5, r: 0.5 }], ["circle", { cx: 17.5, cy: 10.5, r: 0.5 }], ["circle", { cx: 8.5, cy: 7.5, r: 0.5 }], ["circle", { cx: 6.5, cy: 12.5, r: 0.5 }],
    P("M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z")],
  flame: [P("M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z")],
  camera: [P("M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"), ["circle", { cx: 12, cy: 13, r: 3 }]],
  grid: [["rect", { x: 3, y: 3, width: 7, height: 7, rx: 1 }], ["rect", { x: 14, y: 3, width: 7, height: 7, rx: 1 }], ["rect", { x: 14, y: 14, width: 7, height: 7, rx: 1 }], ["rect", { x: 3, y: 14, width: 7, height: 7, rx: 1 }]],
  list: [P("M3 12h.01"), P("M3 18h.01"), P("M3 6h.01"), P("M8 12h13"), P("M8 18h13"), P("M8 6h13")],
  compare: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }], P("M12 3v18")],
  frame: [P("M8 3H5a2 2 0 0 0-2 2v3"), P("M21 8V5a2 2 0 0 0-2-2h-3"), P("M3 16v3a2 2 0 0 0 2 2h3"), P("M16 21h3a2 2 0 0 0 2-2v-3")],
  wire: [P("m12 2 9 5v10l-9 5-9-5V7Z"), P("m3 7 9 5 9-5"), P("M12 22V12"), P("m3 17 9-5 9 5")],
  download: [P("M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"), P("m7 10 5 5 5-5"), P("M12 15V3")],
  history: [P("M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"), P("M3 3v5h5"), P("M12 7v5l4 2")],
  gauge: [P("m12 14 4-4"), P("M3.34 19a10 10 0 1 1 17.32 0")],
  zoomin: [["circle", { cx: 11, cy: 11, r: 8 }], P("m21 21-4.3-4.3"), P("M11 8v6"), P("M8 11h6")],
  zoomout: [["circle", { cx: 11, cy: 11, r: 8 }], P("m21 21-4.3-4.3"), P("M8 11h6")],
  pause: [["rect", { x: 14, y: 4, width: 4, height: 16, rx: 1 }], ["rect", { x: 6, y: 4, width: 4, height: 16, rx: 1 }]],
  send: [P("M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"), P("m21.854 2.147-10.94 10.939")],
  refresh: [P("M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"), P("M3 3v5h5")],
  trash: [P("M3 6h18"), P("M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"), P("M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2")],
  film: [["rect", { x: 2, y: 3, width: 20, height: 18, rx: 2 }], P("M7 3v18"), P("M17 3v18"), P("M2 12h20"), P("M2 7h5"), P("M2 17h5"), P("M17 7h5"), P("M17 17h5")],
  crosshair: [["circle", { cx: 12, cy: 12, r: 9 }], P("M22 12h-4"), P("M6 12H2"), P("M12 6V2"), P("M12 22v-4")],
  move: [P("M5 9l-3 3 3 3"), P("M9 5l3-3 3 3"), P("M15 19l-3 3-3-3"), P("M19 9l3 3-3 3"), P("M2 12h20"), P("M12 2v20")],
  pointer: [P("M4 4l7.07 17 2.51-7.39L21 11.07z")],
  line: [P("M5 19L19 5")],
  arrow: [P("M5 19L19 5"), P("M10 5h9v9")],
  square: [["rect", { x: 3, y: 3, width: 18, height: 18, rx: 2 }]],
  circle: [["circle", { cx: 12, cy: 12, r: 9 }]],
  hash: [P("M4 9h16"), P("M4 15h16"), P("M10 3L8 21"), P("M16 3l-2 18")],
  undo: [P("M3 7v6h6"), P("M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13")],
  redo: [P("M21 7v6h-6"), P("M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7")],
};

/** Élément <svg> de l'icône `name` (taille en px, trait hérité de la couleur du texte). */
export function icon(name, size = 16, cls = "") {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "ico" + (cls ? " " + cls : ""));
  for (const [tag, attrs] of ICONS[name] || []) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}
