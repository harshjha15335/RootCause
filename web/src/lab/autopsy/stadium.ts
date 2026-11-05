import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { formationGroups, type Autopsy, type Pt, type Snap, type Suspect, type Traced } from "./model";
import { ballPath, onFoot, type BallPath } from "./ball";
import { buildArena } from "./arena";
import { goalType, teamMotion } from "./motion";
import { airborne } from "./possession";

/**
 * The Goal Autopsy's 3D stage: a floodlit night stadium where one goal is taken apart, the way
 * the old Tactics Lab did it. The goal, the two plans, the move against the yellow back line,
 * each mistake marked with a ghost where he should have been and the space he left, the
 * suspects' recorded fixed runs side by side, 200 replays each falling into Goal and No goal,
 * the verdict pillars, the fix, and how the engine decides. A goal with no defender at fault
 * keeps the goal, the plans and the move, then an honest answer.
 *
 * The picture is a function of (step, t): React owns the words and the clock; this owns the
 * picture. The scoring side always attacks to the right (x = 105).
 */
export type Beat = "goal" | "plans" | "move" | "mistake" | "runs" | "trial" | "verdict" | "fix" | "engine" | "honest";
export type Step = { beat: Beat; k: number; dur: number };
export type Inset = { left: number; top: number; bottom: number };
export type StageOpts = {
  reduced: boolean;
  phone: boolean;
  dpr: number;
  say: (key: string, vars?: Record<string, string | number>) => string;
  onHover: (html: string | null, x: number, y: number) => void;
  /** screenshots: hold the picture at the given moment */
  still?: boolean;
  /** screenshots: hold the camera move into the step `t` (0 to 1) of the way from step `from` */
  mid?: { from: number; t: number };
};
export type AutopsyStage = {
  show(step: number, t?: number): void;
  setPlaying(p: boolean): void;
  /** Two plans: whose shape to draw (one team at a time) */
  setPlanTeam(team: 0 | 1): void;
  time(): number;
  resize(w: number, h: number, inset: Inset): void;
  dispose(): void;
};

const GOLD = new THREE.Color("#e9c46a");
/** centre of a team's outfield players in a frame */
const shapeCentre = (f: Snap, team: 0 | 1): Pt => {
  const ps = f.pos.slice(team * 11 + 1, team * 11 + 11);
  return [ps.reduce((n, p) => n + p[0], 0) / ps.length, ps.reduce((n, p) => n + p[1], 0) / ps.length];
};
const BUG = new THREE.Color("#c6ff4d");
const ease = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
const clamp01 = (u: number) => Math.min(Math.max(u, 0), 1);
export const clock = (s: number) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, "0")}`;
const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y), n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};

// ---------- the timeline ----------
const GOAL = { lead: 7, fast: 1.2, slow: 3, slowRate: 0.45, hold: 2 };
const goalStart = (a: Autopsy) => Math.max(a.moveFrom, a.endS - GOAL.lead);
/** match second shown t seconds into the goal beat: brisk, then slow motion into the net */
export function goalClock(a: Autopsy, t: number) {
  const s0 = goalStart(a), sl = a.endS - GOAL.slow, ta = (sl - s0) / GOAL.fast;
  if (t < ta) return s0 + t * GOAL.fast;
  return Math.min(a.endS + 0.6, sl + (t - ta) * GOAL.slowRate);
}
/** seconds into the goal beat when slow motion starts */
export const slowAt = (a: Autopsy) => (a.endS - GOAL.slow - goalStart(a)) / GOAL.fast;
const goalDur = (a: Autopsy) => slowAt(a) + (GOAL.slow + 0.6) / GOAL.slowRate + GOAL.hold;

/** the move: brisk build-up, slow motion through the mistakes, then real time to the goal */
function moveSpan(a: Autopsy) {
  const sec = a.kind === "traced" ? a.j.suspects.map((x) => x.second) : [a.endS - 4];
  const slowFrom = Math.max(a.moveFrom, Math.min(...sec) - 5), slowTo = Math.min(a.endS, Math.max(...sec) + 6);
  return { from: a.moveFrom, slowFrom, slowTo, fast: 1.6, slow: 0.5 };
}
export function moveClock(a: Autopsy, t: number) {
  const m = moveSpan(a), ta = (m.slowFrom - m.from) / m.fast;
  if (t < ta) return m.from + t * m.fast;
  const tb = ta + (m.slowTo - m.slowFrom) / m.slow;
  if (t < tb) return m.slowFrom + (t - ta) * m.slow;
  return Math.min(a.endS + 1.5, m.slowTo + (t - tb));
}
const moveDur = (a: Autopsy) => {
  const m = moveSpan(a);
  return (m.slowFrom - m.from) / m.fast + (m.slowTo - m.slowFrom) / m.slow + (a.endS + 1.5 - m.slowTo) + 1.5;
};
/** the suspects replayed side by side: the culprit first, then the next most to blame with a recorded run */
export const shownOf = (a: Traced) => [a.j.culprit, ...a.j.suspects.filter((x) => x !== a.j.culprit)].filter((x) => x.frames.length).slice(0, 2);
/** the suspects the trial counts: everyone with a recorded fixed run, culprit first */
export const trialRows = (a: Traced) => [a.j.culprit, ...a.j.suspects.filter((x) => x !== a.j.culprit)].filter((x) => x.frames.length);
const runsFrom = (a: Traced) => Math.min(...shownOf(a).map((x) => x.start)) - 4;
const runsDur = (a: Traced) => (a.endS + 2 - runsFrom(a)) / 0.9 + 2.5;
const fixSpan = (x: Suspect) => ({ from: x.start - 3, to: x.end + 3 });
const fixDur = (x: Suspect) => { const f = fixSpan(x); return (f.to - f.from) / 0.8 + 1.5; };
export const MISTAKE = { lead: 2.5, dur: 9 };

export function stepsOf(a: Autopsy): Step[] {
  const s: Step[] = [
    { beat: "goal", k: 0, dur: goalDur(a) },
    { beat: "plans", k: 0, dur: 9 },
    { beat: "move", k: 0, dur: moveDur(a) },
  ];
  if (a.kind === "traced") {
    a.mistakes.forEach((_, k) => s.push({ beat: "mistake", k, dur: MISTAKE.dur }));
    if (shownOf(a).length) s.push({ beat: "runs", k: 0, dur: runsDur(a) });
    s.push({ beat: "trial", k: 0, dur: 7.5 });
    s.push({ beat: "verdict", k: 0, dur: 7 });
    if (a.j.culprit.frames.length) s.push({ beat: "fix", k: 0, dur: fixDur(a.j.culprit) });
    s.push({ beat: "engine", k: 0, dur: 8 });
  } else s.push({ beat: "honest", k: 0, dur: 8 });
  return s;
}

// ---------- textures and labels ----------
function texture(c: HTMLCanvasElement) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
function pitchTexture() {
  const k = 16, pad = 6, c = document.createElement("canvas");
  c.width = (105 + 2 * pad) * k;
  c.height = (68 + 2 * pad) * k;
  const g = c.getContext("2d")!;
  g.fillStyle = "#0b2a1c";
  g.fillRect(0, 0, c.width, c.height);
  g.translate(pad * k, pad * k);
  g.scale(k, k);
  // mown stripes, then a fine grain so the grass never looks flat
  for (let i = 0; i < 14; i++) { g.fillStyle = i % 2 ? "#14432c" : "#185034"; g.fillRect(i * 7.5, 0, 7.5, 68); }
  g.fillStyle = "#0f3624";
  g.fillRect(-pad, -pad, 105 + 2 * pad, pad); g.fillRect(-pad, 68, 105 + 2 * pad, pad);
  g.fillRect(-pad, 0, pad, 68); g.fillRect(105, 0, pad, 68);
  for (let n = 0; n < 26000; n++) {
    g.fillStyle = Math.random() < 0.5 ? "rgba(255,255,255,.035)" : "rgba(0,0,0,.06)";
    g.fillRect(Math.random() * 117 - 6, Math.random() * 80 - 6, 0.12, 0.12);
  }
  g.strokeStyle = "rgba(244,247,255,.92)";
  g.lineWidth = 0.13;
  g.strokeRect(0, 0, 105, 68);
  g.beginPath(); g.moveTo(52.5, 0); g.lineTo(52.5, 68); g.stroke();
  g.beginPath(); g.arc(52.5, 34, 9.15, 0, 7); g.stroke();
  g.fillStyle = "rgba(244,247,255,.92)";
  g.beginPath(); g.arc(52.5, 34, 0.3, 0, 7); g.fill();
  for (const side of [0, 1]) {
    const X = (x: number) => (side ? 105 - x : x);
    g.strokeRect(Math.min(X(0), X(16.5)), 13.84, 16.5, 40.32);
    g.strokeRect(Math.min(X(0), X(5.5)), 24.84, 5.5, 18.32);
    const a = Math.acos(5.5 / 9.15);
    g.beginPath();
    if (side) g.arc(X(11), 34, 9.15, Math.PI - a, Math.PI + a); else g.arc(X(11), 34, 9.15, -a, a);
    g.stroke();
    g.beginPath(); g.arc(X(11), 34, 0.25, 0, 7); g.fill();
  }
  return texture(c);
}

/** the ball's skin: hi-vis orange with two white swooshes, so it reads on the grass and its roll shows */
const BALL = new THREE.Color("#ff8a1f");
function ballTexture() {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 128;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ff8a1f";
  g.fillRect(0, 0, 256, 128);
  g.strokeStyle = "#fff4e6";
  g.lineCap = "round";
  g.lineWidth = 12;
  for (const [phase, y0] of [[0, 44], [Math.PI, 84]] as const) {
    g.beginPath();
    for (let x = -8; x <= 264; x += 4) {
      const y = y0 + Math.sin((x / 256) * Math.PI * 4 + phase) * 15;
      if (x < 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
  }
  return texture(c);
}
/** a soft round glow: white at the centre, gone at the edge */
function glowTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d")!, grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grd.addColorStop(0, "rgba(255,255,255,1)");
  grd.addColorStop(0.3, "rgba(255,255,255,.45)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);
  return texture(c);
}
/** one cell of goal net, tiled: a white line along two edges of a dark square (used as alpha) */
function netTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 32;
  const g = c.getContext("2d")!;
  g.fillStyle = "#000";
  g.fillRect(0, 0, 32, 32);
  g.fillStyle = "#fff";
  g.fillRect(0, 0, 32, 3);
  g.fillRect(0, 0, 3, 32);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  return t;
}
/** the net behind a goal mouth 7.32 m wide and 2.44 m high: a roof 1 m deep, a back sloping to the
 * grass 2 m behind the line, and two sides. +x runs from the goal line into the net. */
function netGeometry() {
  const W = 3.66, H = 2.44, TOP = 1, BACK = 2, CELL = 0.24;
  const pos: number[] = [], uv: number[] = [];
  const quad = (q: number[][], t: number[][]) => {
    for (const k of [0, 1, 2, 0, 2, 3]) { pos.push(...q[k]); uv.push(t[k][0] / CELL, t[k][1] / CELL); }
  };
  const slope = Math.hypot(BACK - TOP, H);
  quad([[0, H, -W], [TOP, H, -W], [TOP, H, W], [0, H, W]], [[-W, 0], [-W, TOP], [W, TOP], [W, 0]]);
  quad([[TOP, H, -W], [BACK, 0, -W], [BACK, 0, W], [TOP, H, W]], [[-W, 0], [-W, slope], [W, slope], [W, 0]]);
  for (const z of [-W, W]) quad([[0, 0, z], [0, H, z], [TOP, H, z], [BACK, 0, z]], [[0, 0], [0, H], [TOP, H], [BACK, 0]]);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

type LabelOpts = { color?: string; bg?: string | null; size?: number; h?: number; weight?: number; font?: string };
function label(text: string, o: LabelOpts = {}) {
  const { color = "#f4f1e8", bg = "rgba(6,8,18,.86)", h = 2.6, weight = 700, font = "Hanken Grotesk" } = o;
  // drawn at twice the asked size: a tag on a close-up or a zoomed-in camera stays crisp
  const size = (o.size ?? 40) * 2;
  const c = document.createElement("canvas"), g = c.getContext("2d")!;
  const f = `${weight} ${size}px "${font}", system-ui, sans-serif`;
  g.font = f;
  const w = Math.ceil(g.measureText(text).width) + size;
  c.width = w;
  c.height = Math.round(size * 1.6);
  g.font = f;
  if (bg) { g.fillStyle = bg; g.beginPath(); g.roundRect(0, 0, w, c.height, c.height / 2); g.fill(); }
  g.fillStyle = color;
  g.textBaseline = "middle";
  g.fillText(text, size / 2, c.height / 2 + 1);
  // no fog: a label reads in its own colours however far the camera stands
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture(c), depthTest: false, transparent: true, toneMapped: false, fog: false }));
  s.scale.set((h * w) / c.height, h, 1);
  s.renderOrder = 30;
  s.layers.set(1);
  s.userData.text = text;
  s.userData.base = s.scale.clone();
  return s;
}
function relabel(s: THREE.Sprite, text: string, o: LabelOpts) {
  if (s.userData.text === text) return;
  const n = label(text, o);
  s.material.map?.dispose();
  s.material.map = n.material.map;
  n.material.dispose();
  s.scale.copy(n.scale);
  s.userData.base = n.scale.clone();
  s.userData.text = text;
}
// a close-up shows the pitch twice as large: its labels are drawn at this share of their size
const CLOSE_LABEL = 0.55;
const sized = (s: THREE.Sprite, k: number) => s.scale.copy(s.userData.base).multiplyScalar(k);
function title(text: string, sub: string, color = "#f4f1e8") {
  const c = document.createElement("canvas"), g = c.getContext("2d")!;
  c.width = 1600;
  c.height = 300;
  g.textAlign = "center";
  // long captions ("Cucurella kept his hands off") shrink to fit the canvas instead of running off it
  const fit = (s: string, weight: number, px: number, face: string) => {
    g.font = `${weight} ${px}px ${face}`;
    const w = g.measureText(s).width;
    if (w > 1520) g.font = `${weight} ${Math.floor((px * 1520) / w)}px ${face}`;
  };
  fit(text, 900, 112, `"Anybody", "Arial Narrow", sans-serif`);
  g.fillStyle = color;
  g.fillText(text, 800, 132);
  fit(sub.toUpperCase(), 600, 50, `"Hanken Grotesk", system-ui, sans-serif`);
  g.fillStyle = "rgba(233,196,106,.9)";
  g.fillText(sub.toUpperCase(), 800, 232);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture(c), transparent: true, depthWrite: false, depthTest: false, toneMapped: false, fog: false }));
  s.scale.set(88, 16.5, 1);
  s.renderOrder = 25;
  s.layers.set(1);
  return s;
}
function fat(width: number, o: { dashed?: boolean; order?: number } = {}) {
  const m = new LineMaterial({ linewidth: width, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, dashed: !!o.dashed, dashSize: 1.4, gapSize: 1 });
  const l = new Line2(new LineGeometry(), m);
  l.frustumCulled = false;
  l.renderOrder = o.order ?? 3;
  return l;
}
function setLine(l: Line2, pts: number[], cols: number[]) {
  const g = new LineGeometry();
  g.setPositions(pts);
  g.setColors(cols);
  l.geometry.dispose();
  l.geometry = g;
  if (l.material.dashed) l.computeLineDistances();
}
const yellowLine = (x: number, h = 0.3) => [[x, h, -34, x, h, 34], [0.776, 1, 0.302, 0.776, 1, 0.302]] as const;


// ---------- the stage ----------
export function createStage(canvas: HTMLCanvasElement, a: Autopsy, opts: StageOpts): AutopsyStage {
  const { lab } = a;
  const tr = a.kind === "traced" ? a : null;
  const corner = goalType(a.chance?.honest?.kind) === "corner";
  const say = (k: string, v?: Record<string, string | number>) => opts.say(`s.${k}`, v);
  const sur = (i: number) => lab.names[i].split(" ").slice(-1)[0];
  const backFour = [1, 2, 3, 4].map((k) => a.def * 11 + k);
  /** the defending back line: median depth of the back four, leaving one player out */
  const lineOf = (p: Snap, without = tr ? tr.j.culprit.player : -1) => median(backFour.filter((i) => i !== without).map((i) => p.pos[i][0]));
  const kit = (team: number) => new THREE.Color(lab.clubs[team].kit_primary);
  const trim = (team: number) => new THREE.Color(lab.clubs[team].kit_secondary);
  // shirt-number badge in the team's kit: dark text on a light kit, white on a dark one
  const badge = (team: number) => {
    const c = kit(team), hsl = { h: 0, s: 0, l: 0 };
    c.getHSL(hsl);
    return { bg: `#${c.getHexString()}`, color: hsl.l > 0.5 ? "#0b1028" : "#ffffff" };
  };

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
  renderer.setPixelRatio(opts.dpr);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const sky = document.createElement("canvas");
  sky.width = 4;
  sky.height = 256;
  {
    const g = sky.getContext("2d")!, grd = g.createLinearGradient(0, 0, 0, 256);
    grd.addColorStop(0, "#020309"); grd.addColorStop(0.55, "#070a1d"); grd.addColorStop(1, "#0f1430");
    g.fillStyle = grd;
    g.fillRect(0, 0, 4, 256);
  }
  scene.background = texture(sky);
  scene.fog = new THREE.FogExp2(0x070a1d, 0.0021);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = env;
  scene.environmentIntensity = 0.35;

  const camera = new THREE.PerspectiveCamera(40, 1, 0.5, 2400);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.autoRotateSpeed = 0.5;
  controls.maxDistance = 650;
  controls.minDistance = 18;
  controls.maxPolarAngle = Math.PI * 0.48;

  // ---------- light: a warm key from the main stand, cool sky fill, four floodlights ----------
  scene.add(new THREE.HemisphereLight(0x9fb2ff, 0x0a0f1e, 0.5));
  const key = new THREE.DirectionalLight(0xfff1d6, 2.1);
  key.position.set(-30, 90, 55);
  key.castShadow = true;
  key.shadow.mapSize.setScalar(opts.phone ? 1024 : 2048);
  Object.assign(key.shadow.camera, { left: -70, right: 70, top: 50, bottom: -50, near: 10, far: 240 });
  key.shadow.bias = -0.0004;
  key.shadow.radius = 4;
  scene.add(key);

  const ground = new THREE.Mesh(new THREE.CircleGeometry(1400, 64).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x03050c, roughness: 1 }));
  ground.position.y = -0.4;
  ground.receiveShadow = true;
  scene.add(ground);

  // the stadium: two tiers of seats with a crowd in them, a roof whose leading edge carries the
  // floodlight banks, LED boards round the pitch (arena.ts)
  const arena = buildArena({
    phone: opts.phone, pr: opts.dpr, home: kit(0), away: kit(1),
    logoFont: `"Anybody", "Arial Narrow", sans-serif`, boardFont: `"Hanken Grotesk", system-ui, sans-serif`,
    screen: { score: `${lab.short[0]} ${a.score[0]}–${a.score[1]} ${lab.short[1]}`, line: `${clock(a.goalS)} · ${sur(a.scorer)}` },
  });
  scene.add(arena.group);
  // where the stadium steps away, for the side-by-side pitches: a dark studio floor, a soft pool of
  // light under them and a fine grid that fades out with it
  const studio = (() => {
    const c = document.createElement("canvas");
    c.width = c.height = 1024;
    const g = c.getContext("2d")!;
    g.strokeStyle = "rgba(150,168,255,0.1)";
    g.lineWidth = 1.2;
    for (let k = 0; k <= 1024; k += 24) {
      g.beginPath(); g.moveTo(k, 0); g.lineTo(k, 1024); g.stroke();
      g.beginPath(); g.moveTo(0, k); g.lineTo(1024, k); g.stroke();
    }
    const fall = g.createRadialGradient(512, 512, 0, 512, 512, 512);
    fall.addColorStop(0, "rgba(0,0,0,1)");
    fall.addColorStop(0.6, "rgba(0,0,0,.35)");
    fall.addColorStop(1, "rgba(0,0,0,0)");
    g.globalCompositeOperation = "destination-in";
    g.fillStyle = fall;
    g.fillRect(0, 0, 1024, 1024);
    const pool = g.createRadialGradient(512, 512, 0, 512, 512, 512);
    pool.addColorStop(0, "rgba(46,60,130,0.5)");
    pool.addColorStop(0.5, "rgba(20,26,64,0.35)");
    pool.addColorStop(1, "rgba(4,6,15,0)");
    g.globalCompositeOperation = "destination-over";
    g.fillStyle = pool;
    g.fillRect(0, 0, 1024, 1024);
    const m = new THREE.Mesh(new THREE.PlaneGeometry(560, 400).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ map: texture(c), transparent: true, depthWrite: false, opacity: 0, fog: false }));
    m.position.y = -0.3;
    // under everything that fades: the stadium's apron, then the pitches
    m.renderOrder = -30;
    scene.add(m);
    return m;
  })();
  // verdict light: a real spotlight from the nearest floodlight bank that finds the culprit
  const verdictLight = new THREE.SpotLight(0xfff0c0, 0, 0, 0.11, 0.6, 0);
  verdictLight.position.set(0, 80, 0);
  verdictLight.castShadow = true;
  verdictLight.shadow.mapSize.set(1024, 1024);
  scene.add(verdictLight, verdictLight.target);

  // ---------- a universe: one pitch, 22 pieces, a ball ----------
  const pitchTex = pitchTexture();
  const disc = new THREE.LatheGeometry([[0, 0], [0.95, 0], [1.05, 0.08], [1.05, 0.34], [0.92, 0.46], [0, 0.48]].map(([x, y]) => new THREE.Vector2(x, y)), 40);
  const band = new THREE.TorusGeometry(1.02, 0.07, 10, 48).rotateX(Math.PI / 2).translate(0, 0.36, 0);
  const halo = new THREE.RingGeometry(1.25, 1.7, 48).rotateX(-Math.PI / 2);
  const ballGeo = new THREE.SphereGeometry(0.7, 32, 20);
  const ballSkin = ballTexture(), glowTex = glowTexture(), netTex = netTexture(), netGeo = netGeometry();
  const postGeo = new THREE.CylinderGeometry(0.07, 0.07, 2.5, 16);
  const barGeo = new THREE.CylinderGeometry(0.07, 0.07, 7.6, 16).rotateX(Math.PI / 2);
  const flagPole = new THREE.CylinderGeometry(0.035, 0.035, 1.7, 8);
  const flagCloth = new THREE.PlaneGeometry(0.55, 0.38).translate(0.29, 0, 0);
  type Piece = { t: THREE.Group; body: THREE.Mesh<THREE.LatheGeometry, THREE.MeshPhysicalMaterial>; ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshStandardMaterial>; halo: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>; num: THREE.Sprite; col: THREE.Color };
  type Universe = { g: THREE.Group; pieces: Piece[]; ball: THREE.Mesh; shade: THREE.Mesh; trail: Line2; head: THREE.Sprite; line: Line2; pitch: THREE.Mesh; rim: THREE.LineLoop; verdict: THREE.Sprite; extras: THREE.Material[]; rolled: THREE.Vector3 | null };

  function universe(head: string, sub: string, tint: THREE.ColorRepresentation): Universe {
    const g = new THREE.Group();
    scene.add(g);
    const pitch = new THREE.Mesh(new THREE.PlaneGeometry(117, 80).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ map: pitchTex, roughness: 0.82, metalness: 0, transparent: true }));
    pitch.receiveShadow = true;
    const rim = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints([[-58.5, -40], [58.5, -40], [58.5, 40], [-58.5, 40]].map(([x, z]) => new THREE.Vector3(x, 0.05, z))),
      new THREE.LineBasicMaterial({ color: tint, transparent: true, opacity: 0.9 }),
    );
    g.add(pitch, rim);
    // what else stands on this pitch and fades with it: the goals, their nets, the corner flags
    const extras: THREE.Material[] = [];
    const keep = <M extends THREE.Material>(m: M, base = 1) => { m.userData.base = base; extras.push(m); return m; };
    const postMat = keep(new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.3, roughness: 0.35, transparent: true }));
    const netMat = keep(new THREE.MeshBasicMaterial({ color: 0xffffff, alphaMap: netTex, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false }), 0.55);
    for (const end of [-1, 1]) {
      const goal = new THREE.Group();
      for (const z of [-3.73, 3.73]) {
        const post = new THREE.Mesh(postGeo, postMat);
        post.position.set(0, 1.25, z);
        post.castShadow = true;
        goal.add(post);
      }
      const bar = new THREE.Mesh(barGeo, postMat);
      bar.position.set(0, 2.5, 0);
      bar.castShadow = true;
      goal.add(bar, new THREE.Mesh(netGeo, netMat));
      goal.position.set(end * 52.5, 0, 0);
      goal.rotation.y = end > 0 ? 0 : Math.PI;
      g.add(goal);
    }
    const flagMat = keep(new THREE.MeshStandardMaterial({ color: "#e9c46a", emissive: "#e9c46a", emissiveIntensity: 0.35, side: THREE.DoubleSide, transparent: true }));
    for (const x of [-52.5, 52.5]) for (const z of [-34, 34]) {
      const pole = new THREE.Mesh(flagPole, postMat), cloth = new THREE.Mesh(flagCloth, flagMat);
      pole.position.set(x, 0.85, z);
      cloth.position.set(x, 1.48, z);
      cloth.rotation.y = x > 0 ? Math.PI : 0;
      g.add(pole, cloth);
    }
    const pieces = Array.from({ length: 22 }, (_, i) => {
      const team = i < 11 ? 0 : 1, col = kit(team);
      const t = new THREE.Group();
      const body = new THREE.Mesh(disc, new THREE.MeshPhysicalMaterial({ color: col, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.12, emissive: col, emissiveIntensity: 0.18, transparent: true }));
      body.castShadow = true;
      const ring = new THREE.Mesh(band, new THREE.MeshStandardMaterial({ color: trim(team), metalness: 0.85, roughness: 0.25, transparent: true }));
      const h = new THREE.Mesh(halo, new THREE.MeshBasicMaterial({ color: col.clone().lerp(new THREE.Color("#ffffff"), 0.35), transparent: true, opacity: 0.32, blending: THREE.AdditiveBlending, depthWrite: false }));
      h.position.y = 0.04;
      const num = label(String(lab.numbers[i]), { ...badge(team), size: 30, h: 1.7 });
      num.position.y = 2.2;
      t.add(body, ring, h, num);
      g.add(t);
      return { t, body, ring, halo: h, num, col };
    });
    // hi-vis orange with a soft glow, so it reads on the grass, against both kits and from the far shots
    const ball = new THREE.Mesh(ballGeo, new THREE.MeshStandardMaterial({ map: ballSkin, emissive: BALL, emissiveIntensity: 0.45, roughness: 0.38, metalness: 0, transparent: true }));
    ball.castShadow = true;
    const glow = new THREE.Sprite(keep(new THREE.SpriteMaterial({ map: glowTex, color: BALL, transparent: true, opacity: 0.7, depthWrite: false, blending: THREE.AdditiveBlending }), 0.7));
    glow.scale.setScalar(3);
    ball.add(glow);
    // a dark spot on the grass straight below: it shows how high a ball in the air is
    const shade = new THREE.Mesh(new THREE.CircleGeometry(0.6, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.5, depthWrite: false }));
    shade.renderOrder = 3;
    g.add(ball, shade);
    const trail = fat(4, { order: 4 });
    const line = fat(3.2, { order: 5 });
    const hd = title(head, sub);
    hd.position.set(0, 3, 52);
    const verdict = label(" ", { size: 44, h: 6 });
    verdict.position.set(0, 13, 0);
    verdict.visible = false;
    g.add(trail, line, hd, verdict);
    return { g, pieces, ball, shade, trail, head: hd, line, pitch, rim, verdict, extras, rolled: null };
  }

  // each moving picture's ball, read on a fixed grid of match time and smoothed (ball.ts): the
  // streak is drawn through the same fixed points every frame, so it never shivers as the clock runs
  const paths = new Map<(s: number) => Snap, BallPath>();
  const pathOf = (at: (s: number) => Snap) => {
    let p = paths.get(at);
    if (!p) { p = ballPath(at); paths.set(at, p); }
    return p;
  };
  const TRAIL_S = 2.5;
  function pose(u: Universe, at: (s: number) => Snap, s: number, line = true): Snap {
    const f = at(s), path = pathOf(at), [bx, by, up] = path.at(s);
    f.pos.forEach(([x, y], i) => u.pieces[i].t.position.set(x - 52.5, 0, y - 34));
    // the ball rolls the way it travels; a jump (a new step's moment) leaves it as it was
    const next = new THREE.Vector3(bx - 52.5, up, by - 34);
    if (u.rolled) {
      const dx = next.x - u.rolled.x, dz = next.z - u.rolled.z, d = Math.hypot(dx, dz);
      if (d > 1e-4 && d < 4) u.ball.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(dz / d, 0, -dx / d), d / 0.7));
    }
    u.rolled = next;
    u.ball.position.copy(next);
    u.shade.position.set(bx - 52.5, 0.04, by - 34);
    u.shade.visible = up > 1;
    (u.shade.material as THREE.MeshBasicMaterial).opacity = 0.55 / (1 + (up - 0.75) * 0.25);
    // the ball's last seconds as a streak in its own orange, bright at the ball and gone at its tail
    const pts: number[] = [], cols: number[] = [];
    for (const { p, age } of path.trail(s, TRAIL_S)) {
      pts.push(p[0] - 52.5, p[2], p[1] - 34);
      const o = Math.pow(Math.max(0, 1 - age / TRAIL_S), 1.6);
      cols.push(o, o * 0.66, o * 0.32);
    }
    setLine(u.trail, pts, cols);
    u.line.visible = line;
    if (line) {
      const [p, cl] = yellowLine(lineOf(f) - 52.5);
      setLine(u.line, [...p], [...cl]);
    }
    return { ...f, ball: [bx, by], ballHeight: up };
  }
  function fade(u: Universe, o: number) {
    u.g.visible = o > 0.01;
    (u.pitch.material as THREE.MeshStandardMaterial).opacity = o;
    (u.rim.material as THREE.LineBasicMaterial).opacity = 0.9 * o;
    u.head.material.opacity = o;
    for (const p of u.pieces) { p.body.material.opacity = o; p.ring.material.opacity = o; p.num.material.opacity = o; p.halo.material.opacity = 0.32 * o; }
    (u.ball.material as THREE.MeshStandardMaterial).opacity = o;
    for (const m of u.extras) m.opacity = (m.userData.base ?? 1) * o;
    u.trail.material.opacity = o;
    u.line.material.opacity = o;
  }

  const shown = tr ? shownOf(tr) : [];
  const [S1, S2] = shown as (Suspect | undefined)[];
  const real = universe(say("real"), say("realSub"), 0x8ea2ff);
  const runnerSur = (x: Suspect) => (x.runner == null ? "" : sur(x.runner));
  // each kind of mistake has its own words: the replay's title, the tag on him, the fixed spot's label
  const WORDS: Record<Suspect["kind"], { ifFixed: string; tag: string; on: string }> = {
    line: { ifFixed: "ifHeld", tag: "behind", on: "onLine" },
    runner: { ifFixed: "ifTight", tag: "lost", on: "onRunner" },
    collision: { ifFixed: "ifCover", tag: "collided", on: "onCover" },
    foul: { ifFixed: "ifHandsOff", tag: "fouled", on: "onHandsOff" },
  };
  const namesOf = (x: Suspect) => ({ name: sur(x.player), runner: runnerSur(x), mate: x.partner == null ? "" : sur(x.partner) });
  const ifFixed = (x: Suspect) => say(WORDS[x.kind].ifFixed, namesOf(x));
  const uA = S1 ? universe(ifFixed(S1), say("replaySub"), GOLD) : null;
  const uB = S2 ? universe(ifFixed(S2), say("replaySub"), 0xf2a093) : null;
  real.head.visible = false;
  // every picture's ball flies the same flights (a cross, a header, a clearance), so a ball in the
  // air in the goal and the move is in the air in the mistakes, the test, the verdict and the fix too
  const realAt = onFoot(airborne(a, (s: number) => a.frame(s)), a.att);
  const liveAt = onFoot(teamMotion(a), a.att);
  const at1 = onFoot(airborne(a, (s: number) => tr!.j.replay(S1!, s), S1?.end), a.att);
  const at2 = onFoot(airborne(a, (s: number) => tr!.j.replay(S2!, s), S2?.end), a.att);
  const suspects = tr ? tr.j.suspects : [];
  const culprit = tr ? tr.j.culprit : null;

  // ---------- props ----------
  const ring = (col: THREE.Color) => {
    const m = new THREE.Mesh(new THREE.RingGeometry(2, 2.5, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: col, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    m.position.y = 0.06;
    return m;
  };
  const marks = suspects.map((x) => {
    const r = ring(BUG);
    real.pieces[x.player].t.add(r);
    const tag = label(say(WORDS[x.kind].tag, { num: lab.numbers[x.player], m: x.behind.toFixed(1), ...namesOf(x) }), { color: "#0b1028", bg: "#c6ff4d", size: 32, h: 2.4 });
    tag.position.y = 5;
    real.pieces[x.player].t.add(tag);
    return { x, r, tag };
  });
  const scorerRing = ring(new THREE.Color("#ffffff"));
  real.pieces[a.scorer].t.add(scorerRing);
  // a penalty's foul: the man fouled ringed on the pitch, the fouler named
  const pen = a.chance?.honest?.penalty;
  const foulRing = ring(new THREE.Color("#ffffff"));
  real.g.add(foulRing);
  const foulTag = label(a.foul && pen ? say("foul", { name: pen.by, on: pen.on }) : " ", { color: "#0b1028", bg: "#c6ff4d", size: 30, h: 2.2 });
  foulTag.center.set(0.5, -0.35);
  foulTag.renderOrder = 40;
  real.g.add(foulTag);
  const pillars = suspects.map((x) => {
    const h = Math.max(0.5, (x.blame / 100) * 30), top = x === culprit;
    const geo = new THREE.CylinderGeometry(1.25, 1.25, h, 32, 1, true);
    geo.translate(0, h / 2, 0);
    const m = new THREE.Mesh(geo, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      uniforms: { o: { value: 0 }, c: { value: top ? BUG : new THREE.Color("#f2a093") }, h: { value: h } },
      vertexShader: "uniform float o; uniform float h; varying float vY; void main(){ vY = position.y / h; vec3 p = position; p.y *= o; gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.); }",
      fragmentShader: "uniform vec3 c; uniform float o; varying float vY; void main(){ gl_FragColor = vec4(c * (0.2 + 0.8 * vY) * o, 1.); }",
    }));
    const tag = label(say("blame", { p: Math.round(x.blame), name: sur(x.player) }), { color: "#0b1028", bg: top ? "#c6ff4d" : "#f2a093", size: 34, h: 2.8 });
    const g = new THREE.Group();
    g.add(m, tag);
    real.g.add(g);
    return { x, g, m, tag, h };
  });
  // the verdict's shaft of light: from a lamp on the roof's edge down onto the culprit, wide at the
  // grass, so from any angle it comes down out of the floodlights rather than up into the sky
  const cone = (() => {
    const geo = new THREE.CylinderGeometry(0.3, 4.4, 1, 48, 1, true);
    geo.translate(0, 0.5, 0);
    const m = new THREE.Mesh(geo, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, uniforms: { o: { value: 0 } },
      vertexShader: "varying float vY; void main(){ vY = position.y; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }",
      fragmentShader: "uniform float o; varying float vY; void main(){ float a = smoothstep(0., .06, vY) * (.4 + .6 * vY); gl_FragColor = vec4(vec3(1., .92, .62) * a * .13 * o, 1.); }",
    }));
    m.frustumCulled = false;
    scene.add(m);
    return m;
  })();
  const goalTitle = title(`${say("goalWord")}  ${a.score.join("–")}`, `${clock(a.goalS)} · ${lab.names[a.scorer]}`, "#ffffff");
  goalTitle.position.set(30, 17, 0);
  real.g.add(goalTitle);

  // the plans, as constellations
  const shapeLines = Array.from({ length: 6 }, () => fat(2.2, { order: 4 }));
  real.g.add(...shapeLines);
  const blocks = [0, 1].map((k) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: kit(k), transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
    m.position.y = 0.04;
    real.g.add(m);
    return m;
  });
  const planTag = label(say("planLine", { team: lab.clubs[a.def].name }), { color: "#0b1028", bg: "#c6ff4d", size: 32, h: 2.4 });
  // the two plans show one team's shape at a time, the defending side's first
  let planTeam: 0 | 1 = a.def, planTagFor: 0 | 1 | null = null;
  real.g.add(planTag);

  // each mistake: a ghost where he should have been, an arrow to it, and the grass he left to an attacker
  const mGhost = new THREE.Mesh(disc, new THREE.MeshBasicMaterial({ color: BUG, transparent: true, opacity: 0, depthWrite: false }));
  const mGhostTag = label(" ", { color: "#0b1028", bg: "#c6ff4d", size: 30, h: 2.2 });
  const mArrow = fat(3, { dashed: true, order: 6 });
  const maxCells = Math.max(1, ...(tr ? tr.mistakes.map((m) => m.cells.length) : [1]));
  const cells = new THREE.InstancedMesh(new THREE.PlaneGeometry(1.36, 1.36).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: BUG, transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending }), maxCells);
  cells.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  cells.count = 0;
  cells.frustumCulled = false;
  cells.renderOrder = 5;
  mGhostTag.center.set(1.08, 0.5);
  mGhostTag.renderOrder = 40;
  const spaceTag = label(say("space"), { color: "#c6ff4d", bg: "rgba(6,8,18,.82)", size: 28, h: 2 });
  const mStem = fat(2, { order: 6 });
  real.g.add(mGhost, mGhostTag, mArrow, cells, spaceTag, mStem);

  // 200 replays each, falling into Goal and No goal
  const binsFor = (u: Universe, goals: number, trials: number) => {
    const g = new THREE.Group();
    g.position.set(0, 26, 0);
    u.g.add(g);
    const glass = new THREE.MeshPhysicalMaterial({ color: 0xd8e0ff, transparent: true, opacity: 0.08, roughness: 0.05, metalness: 0, depthWrite: false, side: THREE.DoubleSide });
    for (const side of [-1, 1]) {
      const box = new THREE.Mesh(new THREE.BoxGeometry(20, 22, 8), glass);
      box.position.set(side * 12, 11, 0);
      const e = new THREE.LineSegments(new THREE.EdgesGeometry(box.geometry), new THREE.LineBasicMaterial({ color: side < 0 ? GOLD : 0x6b75a8, transparent: true, opacity: 0.8 }));
      e.position.copy(box.position);
      g.add(box, e);
    }
    const cap = [label(say("binGoal"), { color: "#1b1600", bg: "#e9c46a", size: 40, h: 4.2, weight: 800 }), label(say("binNo"), { color: "#eef1ff", bg: "rgba(60,70,120,.95)", size: 40, h: 4.2, weight: 800 })];
    cap[0].position.set(-12, -3.4, 4.5);
    cap[1].position.set(12, -3.4, 4.5);
    const count = label(" ", { size: 56, h: 5.4, weight: 800 });
    count.position.set(0, 27.5, 0);
    g.add(...cap, count);
    const balls = new THREE.InstancedMesh(new THREE.SphereGeometry(0.62, 14, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3, emissive: 0xffffff, emissiveIntensity: 0.25 }), trials);
    balls.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    g.add(balls);
    // goals stack left, misses right, 8 wide by 3 deep a layer, in a fixed shuffled order
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const order = Array.from({ length: trials }, (_, k) => k).sort(() => rnd() - 0.5);
    let gi = 0, mi = 0;
    const slots = order.map((k) => {
      const goal = k < goals, n = goal ? gi++ : mi++;
      return { goal, x: (goal ? -12 : 12) + ((n % 8) - 3.5) * 2.2, z: ((Math.floor(n / 8) % 3) - 1) * 2.2, y: 0.7 + Math.floor(n / 24) * 1.5, delay: rnd() * 2.6 };
    });
    return { g, balls, slots, count, trials };
  };
  const bins = culprit && uA ? [binsFor(real, culprit.base, culprit.trials), binsFor(uA, S1!.fixed, S1!.trials), ...(uB ? [binsFor(uB, S2!.fixed, S2!.trials)] : [])] : [];
  const m4 = new THREE.Matrix4();
  function rain(b: (typeof bins)[number], t: number) {
    let landed = 0, goals = 0;
    b.slots.forEach((s, k) => {
      const u = t - s.delay;
      if (u <= 0) { m4.makeScale(0, 0, 0); b.balls.setMatrixAt(k, m4); return; }
      let y = 34 - 30 * u * u;
      if (y <= s.y) { y = s.y; landed++; if (s.goal) goals++; }
      m4.makeTranslation(s.x, y, s.z);
      b.balls.setMatrixAt(k, m4);
    });
    b.balls.instanceMatrix.needsUpdate = true;
    return { landed, goals };
  }

  // the fix: the culprit's universe, with a ghost where he really was and the offside line
  const offFlag = label(" ", { color: "#0b1028", bg: "#c6ff4d", size: 30, h: 2.2 });
  const offLine = fat(3, { dashed: true, order: 6 });
  // drawn over the markers: on a foul it sits half under the man he held, and must still read
  const ghost = new THREE.Mesh(disc, new THREE.MeshBasicMaterial({ color: 0xd04848, transparent: true, opacity: 0.85, depthWrite: false, depthTest: false }));
  ghost.renderOrder = 35;
  // from where he really was to where the fix puts him
  const fixArrow = fat(3, { order: 6 });
  const ghostTag = label(S1 ? say("ghost", { name: sur(S1.player) }) : " ", { color: "#f4f1e8", bg: "rgba(150,40,40,.92)", size: 30, h: 2.2 });
  // the ghost's label hangs below it, the fixed player's sits above him: never on a marker or each other
  ghostTag.center.set(0.5, 1.25);
  ghostTag.renderOrder = 40;
  const fixTag = label(S1 ? say(WORDS[S1.kind].on, namesOf(S1)) : " ", { color: "#0b1028", bg: "#c6ff4d", size: 30, h: 2.2 });
  fixTag.center.set(0.5, -0.35);
  fixTag.renderOrder = 40;
  // when the two spots are a stride apart, each label stands off on a stem instead of on the pair
  const ghostStem = fat(2, { order: 6 }), fixStem = fat(2, { order: 6 });
  uA?.g.add(offFlag, offLine, ghost, ghostTag, fixTag, fixArrow, ghostStem, fixStem);

  // ---------- steps: camera shots and where the universes stand ----------
  const steps = stepsOf(a);
  type Lay = [number, number, number, number, number];
  type Layout = { real: Lay; a: Lay; b: Lay };
  // one pitch at a time stands in the stadium: the fixed one dissolves in over the real one, in place,
  // instead of sliding in through the stands (a hair higher, so the two never fight for the same depth)
  const SOLO: Layout = { real: [0, 0, 0, 0, 1], a: [0, 0.03, 0, 0, 0], b: [0, 0.06, 0, 0, 0] };
  const FIX: Layout = { real: [0, 0, 0, 0, 0], a: [0, 0.03, 0, 0, 1], b: [0, 0.06, 0, 0, 0] };
  // the test: what happened and the culprit's fix, flat and side by side (stacked on phones)
  const PAIR: Layout = { real: [-60, 0, 0, 0, 1], a: [60, 0, 0, 0, 1], b: [180, 0, 0, 0, 0] };
  // stacked, with a gap between them for the lower pitch's title
  const PAIR_COLUMN: Layout = { real: [0, 0, -44, 0, 1], a: [0, 0, 44, 0, 1], b: [0, 0, 160, 0, 0] };
  let w = 1, h = 1, inset = { left: 0, top: 0, bottom: 0 };
  // a phone, or any screen standing upright: side-by-side pitches stack, and the shots stand further off
  const phone = () => w < 720 || w / h < 0.9;
  const beatOf = (i: number) => steps[i].beat;
  const multi = (b: Beat) => b === "runs" || b === "trial";
  const layoutOf = (b: Beat) => (multi(b) ? (phone() ? PAIR_COLUMN : PAIR) : b === "fix" ? FIX : SOLO);
  const SHOTS: Partial<Record<Beat, { pos: number[]; at: number[] }>> = {
    goal: { pos: [-4, 46, 68], at: [34, 0, 0] },
    plans: { pos: [0, 118, 60], at: [0, 0, 4] },
    move: { pos: [-46, 50, 82], at: [22, 0, 2] },
    // ~240 m of pitches in the ~990 px right of the card on a 1440 × 900 window (40° fov)
    runs: { pos: [0, 281, 59], at: [0, 0, 0] },
    // the same pair from lower down, so the bins of replays standing on each pitch read
    trial: { pos: [0, 200, 206], at: [0, 14, 0] },
    verdict: { pos: [-8, 40, 70], at: [34, 6, 2] },
    fix: { pos: [-12, 34, 58], at: [30, 0, 2] },
    engine: { pos: [-70, 120, 150], at: [10, 0, 0] },
    honest: { pos: [-16, 44, 62], at: [36, 0, 0] },
  };
  const closeFix = (m: { real: number[]; ghost: number[] }) => Math.hypot(m.real[0] - m.ghost[0], m.real[1] - m.ghost[1]) < 6;
  const shotOf = (i: number) => {
    const b = beatOf(i);
    if (corner && (b === "plans" || b === "move")) return { pos: [18, 95, 95], at: [40, 0, 0] };
    // stacked pitches: a tall phone needs the camera further off than an upright tablet does
    if (phone() && b === "runs") return { pos: [0, w / h > 0.55 ? 300 : 372, 46], at: [0, 0, -6] };
    if (phone() && multi(b)) return { pos: [0, 300, 150], at: [0, 14, 0] };
    if (b === "fix" && tr) {
      const m = tr.mistakes.find((q) => q.x === tr.j.culprit) ?? tr.mistakes[0];
      const px = (m.real[0] + m.ghost[0]) / 2 - 52.5, pz = (m.real[1] + m.ghost[1]) / 2 - 34;
      // a fix a stride from where he stood (a foul, a collision) is shown from twice as close
      const z = (phone() ? 1.7 : 1) * (closeFix(m) ? 0.5 : 1);
      return { pos: [px - 30 * z, 46 * z, pz + 52 * z], at: [px + 4, 0, pz] };
    }
    if (b === "mistake" && tr) {
      // close on the defender, from behind the attack, high enough to see the line he broke
      const m = tr.mistakes[steps[i].k], px = (m.real[0] + m.ghost[0]) / 2 - 52.5, pz = m.real[1] - 34;
      const z = (phone() ? 1.7 : 1) * (closeFix(m) ? 0.6 : 1);
      return { pos: [px - 34 * z, 44 * z, pz + 44 * z], at: [px + 4, 0, pz] };
    }
    return SHOTS[b]!;
  };

  let step = 0, since = 0, trans = 1, playing = false, shift = 1, motionRequested = false;
  let from: { cam: THREE.Vector3; at: THREE.Vector3; lay: Layout } | null = null;
  let lay: Layout = JSON.parse(JSON.stringify(SOLO));
  camera.position.set(-10, 170, 170);
  const place = (u: Universe, l: Lay) => { u.g.position.set(l[0], l[1], l[2]); u.g.rotation.y = l[3]; fade(u, l[4]); };

  // a penalty's story ends at the foul: the verdict holds on it, not the second before the kick
  const verdictAt = culprit ? Math.min(culprit.second + 2, a.endS < a.goalS ? a.endS : a.goalS - 1) : a.goalS - 1;
  // with reduced motion each step holds on its telling moment
  const keyTime = (b: Beat) => {
    if (b === "goal") return goalDur(a);
    if (b === "plans") return 4;
    if (b === "move") {
      const target = culprit ? culprit.second : a.endS;
      for (let t = 0; t < 60; t += 0.1) if (moveClock(a, t) >= target) return t;
      return 99;
    }
    if (b === "mistake") return 6;
    if (b === "fix" && S1) return (S1.end - fixSpan(S1).from) / 0.8;
    return 99;
  };

  function draw(dt: number, timelineDt = dt) {
    if (playing && !opts.still) since += timelineDt;
    if (!opts.mid) trans += dt;
    const b = beatOf(step), k = steps[step].k;
    const frozen = opts.reduced && !motionRequested;
    const sx = frozen ? keyTime(b) : since;
    const T = opts.reduced || (opts.still && !opts.mid) ? 1 : clamp01(trans / 2.4), e = ease(T);
    const shot = shotOf(step), to = layoutOf(b);
    if (from) {
      camera.position.lerpVectors(from.cam, new THREE.Vector3(...shot.pos), e);
      controls.target.lerpVectors(from.at, new THREE.Vector3(...shot.at), e);
      for (const key of ["real", "a", "b"] as const) lay[key] = from.lay[key].map((v, n) => v + (to[key][n] - v) * e) as Lay;
      if (T >= 1) from = null;
    }
    // keep the picture clear of the card: right on wide screens, up on phones
    shift += (1 - shift) * (opts.reduced ? 1 : Math.min(1, dt * 3));
    if (w >= 900) camera.setViewOffset(w, h, (-inset.left / 2) * shift, ((inset.bottom - inset.top) / 2) * 0.4 * shift, w, h);
    else camera.setViewOffset(w, h, 0, ((inset.bottom - inset.top) / 2) * shift, w, h);
    place(real, lay.real);
    if (uA) place(uA, lay.a);
    if (uB) place(uB, lay.b);
    // Pitches overlap while they slide apart and share one spot while the fix dissolves in over the
    // real one. A fading pitch writes no depth and is drawn after the ones under it, so it never
    // blanks them out (the floor used to show through both); and grass under a coincident pitch
    // stays whole until the grass over it is, so the cross-fade never thins the pitch.
    const stack: [Universe | null, Lay][] = [[real, lay.real], [uA, lay.a], [uB, lay.b]];
    stack.forEach(([u, l], k) => {
      if (!u) return;
      let o = l[4];
      for (const [v, m] of stack.slice(k + 1)) if (v && Math.hypot(l[0] - m[0], l[2] - m[2]) < 2) o = Math.min(1, o + m[4]);
      const grass = u.pitch.material as THREE.MeshStandardMaterial;
      grass.opacity = o;
      grass.depthWrite = o > 0.999;
      u.pitch.renderOrder = -3 + k;
    });
    // shirt numbers hold one size on screen, so a close-up no longer blows them up over each other;
    // the streak is finer on the small side-by-side pitches
    const near = Math.min(Math.max(camera.position.distanceTo(controls.target) / 90, 0.5), 1.15);
    for (const u of [real, uA, uB]) {
      if (!u) continue;
      for (const p of u.pieces) sized(p.num, near);
      u.trail.material.linewidth = multi(b) ? 2.2 : 3.2;
    }

    // defaults; each beat turns on what it needs
    for (const m of marks) { m.r.visible = false; m.tag.visible = false; }
    for (const p of pillars) p.g.visible = false;
    scorerRing.visible = false;
    foulRing.visible = foulTag.visible = false;
    cone.visible = false;
    verdictLight.intensity = 0;
    offFlag.visible = offLine.visible = ghost.visible = ghostTag.visible = fixTag.visible = fixArrow.visible = false;
    ghostStem.visible = fixStem.visible = false;
    mGhost.visible = mGhostTag.visible = mArrow.visible = spaceTag.visible = mStem.visible = false;
    cells.count = 0;
    shapeLines.forEach((l) => (l.visible = false));
    blocks.forEach((m) => (m.material.opacity = 0));
    planTag.visible = false;
    bins.forEach((x) => (x.g.visible = false));
    goalTitle.visible = false;
    // the real pitch is titled only where it sits beside a fixed one; titles stand under pitches side
    // by side, and over each (smaller) when a phone stacks them, so none lands on the other pitch. A
    // phone's trial leaves the naming to its replay counts, which would stand on the titles
    const titled = !(phone() && b === "trial");
    if (uA) uA.head.visible = titled;
    real.head.visible = multi(b) && titled;
    for (const u of [real, uA, uB]) {
      if (!u) continue;
      u.head.position.set(0, 3, phone() ? -46 : 52);
      // the trial's wider shot leaves less room at the sides: its titles are drawn a little smaller
      const k = phone() ? 0.75 : b === "trial" ? 0.84 : 1;
      u.head.scale.set(88 * k, 16.5 * k, 1);
    }
    for (const u of [real, uA, uB]) {
      if (!u) continue;
      u.verdict.visible = false;
      for (const p of u.pieces) { p.body.material.color.copy(p.col); p.body.material.emissive.copy(p.col); p.body.material.emissiveIntensity = 0.18; p.t.scale.setScalar(1); }
    }
    const floods = step === 0 ? (n: number) => clamp01((sx - 0.3 - n * 0.35) * 3) : () => 1;
    // the stadium stands round one pitch: it has faded away before side-by-side pitches spread out
    // past its stands, and comes back once they have come together again
    const spread = Math.max(0, ...[lay.real, lay.a, lay.b].filter((l) => l[4] > 0.01).map((l) => Math.hypot(l[0], l[2])));
    const presence = 1 - ease(clamp01(spread / 9));
    // a pitch's coloured outline tells two side-by-side pitches apart; inside the stadium the boards
    // and the stands frame it, and the line would only draw a box round the grass
    for (const u of [real, uA, uB]) if (u) (u.rim.material as THREE.LineBasicMaterial).opacity *= 1 - 0.9 * presence;
    let dimHouse = 0;
    // the goal step opens on a dark stadium: the pitch takes its light as the banks come on
    const lit = [0, 1, 2, 3].reduce((n, k) => n + floods(k), 0) / 4;
    key.intensity = 2.1 * (0.25 + 0.75 * lit);

    const glow = (u: Universe, i: number, col: THREE.Color, s = 0.8) => { const m = u.pieces[i].body.material; m.color.copy(col); m.emissive.copy(col); m.emissiveIntensity = s; };
    const goalFlash = (s: number) => {
      const g = s - a.goalS;
      if (g <= 0) return;
      goalTitle.visible = true;
      goalTitle.material.opacity = clamp01(g * 2);
    };
    const verdictScene = (t: number) => {
      // the pitch dims, one pillar per suspect rises, a spotlight finds the culprit
      const f = pose(real, realAt, verdictAt);
      for (const p of real.pieces) { p.body.material.color.copy(p.col).multiplyScalar(0.3); p.body.material.emissiveIntensity = 0.04; }
      for (const x of suspects) glow(real, x.player, x === culprit ? BUG : new THREE.Color("#f2a093"), 0.6);
      if (!culprit) return;
      real.pieces[culprit.player].t.scale.setScalar(1.25);
      pillars.forEach((p, n) => {
        const [x, y] = f.pos[p.x.player];
        p.g.visible = true;
        p.g.position.set(x - 52.5, 0, y - 34);
        const o = ease(clamp01((t - 0.6 - n * 0.45) / 1.6));
        (p.m.material as THREE.ShaderMaterial).uniforms.o.value = o;
        p.tag.position.set(0, p.h * o + 2.6, 0);
        p.tag.material.opacity = o;
      });
      const [cx, cy] = f.pos[culprit.player];
      const so = ease(clamp01((t - 2) / 1.2));
      const on = real.g.localToWorld(new THREE.Vector3(cx - 52.5, 0, cy - 34)), lamp = arena.lampOver(on.x, on.z);
      const up = lamp.clone().sub(on);
      cone.visible = true;
      cone.position.copy(on);
      cone.scale.set(1, up.length(), 1);
      cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), up.normalize());
      (cone.material as THREE.ShaderMaterial).uniforms.o.value = so;
      verdictLight.position.copy(lamp);
      verdictLight.target.position.copy(on);
      verdictLight.intensity = 5 * so;
      dimHouse = 0.75 * so;
      key.intensity *= 1 - 0.65 * so;
    };

    if (b === "goal") {
      const s = goalClock(a, sx);
      pose(real, liveAt, s, false);
      goalFlash(s);
    } else if (b === "plans") {
      // Show the team shapes in motion during the build-up, rather than parking every
      // player on a static formation after the first two seconds.
      const s = Math.min(a.moveFrom + sx * 0.65, a.endS - 1);
      const f = pose(real, liveAt, s, false), u = ease(clamp01(sx / 1.8));
      const shown = planTeam, defending = shown === a.def;
      // the other side steps back so one shape reads
      real.pieces.forEach((q, i) => {
        if (Math.floor(i / 11) === shown) return;
        q.body.material.color.copy(q.col).multiplyScalar(0.3);
        q.body.material.emissiveIntensity = 0.03;
      });
      for (const team of [shown] as const) {
        const col = kit(team).lerp(new THREE.Color("#ffffff"), 0.2);
        (corner ? [] : formationGroups(a.plan, team)).forEach((ps, unit) => {
          const pts: number[] = [], cols: number[] = [];
          ps.forEach((i) => {
            const p = real.pieces[i].t.position;
            pts.push(p.x, 0.4, p.z);
            cols.push(col.r * u, col.g * u, col.b * u);
          });
          const line = shapeLines[team * 3 + unit];
          if (ps.length > 1) setLine(line, pts, cols);
          line.visible = ps.length > 1;
        });
      }
      blocks.forEach((m, team) => {
        if (team !== shown) return;
        const xs = Array.from({ length: 11 }, (_, n) => team * 11 + n).filter((i) => a.plan.unit[i] !== "gk").map((i) => f.pos[i]);
        if (!xs.length) return;
        const x0 = Math.min(...xs.map((p) => p[0])), x1 = Math.max(...xs.map((p) => p[0]));
        const y0 = Math.min(...xs.map((p) => p[1])), y1 = Math.max(...xs.map((p) => p[1]));
        m.scale.set(x1 - x0, 1, y1 - y0);
        m.position.set((x0 + x1) / 2 - 52.5, 0.04, (y0 + y1) / 2 - 34);
        m.material.opacity = corner ? 0 : 0.07 * u;
      });
      const depth = lineOf(f);
      const [p, cl] = yellowLine(depth - 52.5);
      setLine(real.line, [...p], cl.map((v) => v * u));
      // the yellow back line belongs to the side without the ball
      real.line.visible = !corner && defending;
      if (planTagFor !== shown) {
        planTagFor = shown;
        relabel(planTag, defending ? say("planLine", { team: lab.clubs[shown].name }) : say("planIn", { team: lab.clubs[shown].name }), { color: "#0b1028", bg: "#c6ff4d", size: 32, h: 2.4 });
      }
      planTag.visible = !corner && u > 0.6;
      const mid = shapeCentre(f, shown);
      planTag.position.set((defending ? depth : mid[0]) - 52.5, 4, defending ? -30 : mid[1] - 34 - 14);
    } else if (b === "move") {
      const s = moveClock(a, sx);
      const f = pose(real, liveAt, s, !corner || a.kind === "traced");
      for (const m of marks) {
        const r = m.x.runner;
        // a collision or a foul is a moment, not a position: lit for a second or so either side of it
        const on = m.x.kind === "collision" || m.x.kind === "foul"
          ? Math.abs(s - m.x.second) < 1.5
          : m.x.kind === "runner" && r != null
            ? Math.hypot(f.pos[m.x.player][0] - f.pos[r][0], f.pos[m.x.player][1] - f.pos[r][1]) > 3
            : f.pos[m.x.player][0] - lineOf(f, m.x.player) > 2.5;
        m.r.visible = on;
        m.r.material.opacity = 0.6 + 0.4 * Math.sin(performance.now() / 160);
        m.tag.visible = on && Math.abs(s - m.x.second) < 4;
        if (on) glow(real, m.x.player, BUG);
      }
      goalFlash(s);
    } else if (b === "mistake" && tr) {
      const m = tr.mistakes[k], who = m.x.player;
      const s = m.x.second - MISTAKE.lead + Math.min(sx, MISTAKE.lead);
      const f = pose(real, realAt, s, false);
      const line = lineOf(f, who);
      const [p, cl] = yellowLine(line - 52.5);
      setLine(real.line, [...p], [...cl]);
      real.line.visible = m.x.kind === "line";
      const u = ease(clamp01((sx - MISTAKE.lead) / 1.4));
      const mk = marks.find((q) => q.x === m.x);
      // his tag names the mistake until the fixed spot appears beside him; then the ghost's label takes over
      if (mk) { mk.r.visible = true; mk.tag.visible = sx > MISTAKE.lead * 0.6 && u < 0.05; mk.r.material.opacity = 0.7 + 0.3 * Math.sin(performance.now() / 160); }
      glow(real, who, BUG);
      // everyone else steps back so the one mistake reads
      real.pieces.forEach((q, i) => { if (i !== who && i !== a.scorer) { q.body.material.color.copy(q.col).multiplyScalar(1 - 0.45 * u); q.body.material.emissiveIntensity = 0.18 * (1 - u); } });
      const [rx, ry] = f.pos[who], [gx, gy] = m.ghost;
      mGhost.visible = mGhostTag.visible = mArrow.visible = u > 0.01;
      (mGhost.material as THREE.MeshBasicMaterial).opacity = 0.5 * u;
      mGhost.position.set(gx - 52.5, 0, gy - 34);
      relabel(mGhostTag, say(WORDS[m.x.kind].on, namesOf(m.x)), { color: "#0b1028", bg: "#c6ff4d", size: 30, h: 2.2 });
      // a stride from where he stood, the label rises above the fixed spot on a stem, clear of the pair
      const near = closeFix(m);
      sized(mGhostTag, near ? CLOSE_LABEL : 1);
      mGhostTag.center.set(near ? 0.5 : 1.08, near ? -0.35 : 0.5);
      mGhostTag.position.set(near ? gx - 52.5 : gx - 53.5, near ? 6 : 1.6, gy - 34);
      mGhostTag.material.opacity = u;
      mStem.visible = near && u > 0.01;
      setLine(mStem, [gx - 52.5, 0.6, gy - 34, gx - 52.5, 6, gy - 34], [0.776, 1, 0.302, 0.776, 1, 0.302]);
      const yy = 0.5;
      setLine(mArrow, [rx - 52.5, yy, ry - 34, rx + (gx - rx) * u - 52.5, yy, ry + (gy - ry) * u - 34], [0.776, 1, 0.302, 0.776, 1, 0.302]);
      // the space he left: cells an attacker reaches first as played, that he would reach first if fixed
      const cu = clamp01((sx - MISTAKE.lead - 1.2) / 1.6);
      if (cu > 0 && m.cells.length) {
        cells.count = m.cells.length;
        m.cells.forEach(([x, y], n) => {
          const sc = clamp01(cu * 1.6 - (n / m.cells.length) * 0.6);
          m4.makeScale(sc, 1, sc).setPosition(x - 52.5, 0.08, y - 34);
          cells.setMatrixAt(n, m4);
        });
        cells.instanceMatrix.needsUpdate = true;
        const cx = m.cells.reduce((q, c) => q + c[0], 0) / m.cells.length, cy = m.cells.reduce((q, c) => q + c[1], 0) / m.cells.length;
        // keep it clear of the ghost's label: below the cells, on the side away from the ghost
        const away = cy >= gy ? 1 : -1;
        spaceTag.visible = cu > 0.5 && Math.hypot(cx - gx, cy - gy) > 6;
        spaceTag.position.set(cx - 52.5, 0.6, cy - 34 + away * 5);
      }
    } else if ((b === "runs" || b === "trial") && uA && S1) {
      const s = b === "runs" ? (frozen ? a.endS + 2 : Math.min(runsFrom(tr!) + sx * 0.9, a.endS + 2)) : a.endS + 2;
      pose(real, realAt, Math.min(s, a.endS + 1));
      pose(uA, at1, s);
      if (uB && S2) pose(uB, at2, s);
      if (b === "runs") {
        const ends: [Universe | null, Suspect | null][] = [[real, null], [uA, S1], [uB, S2 ?? null]];
        for (const [u, x] of ends) {
          if (!u) continue;
          const done = x ? s >= x.end : s >= a.endS;
          if (!done) continue;
          const note = x ? x.note : "goal";
          const txt = note === "offside" ? say("runOffside") : note === "goal" ? (x ? say("runGoalAnyway") : say("runGoal")) : say("runNoGoal");
          relabel(u.verdict, txt, { color: "#0b1028", bg: note === "goal" ? "#f4f1e8" : "#c6ff4d", size: 44, h: 6 });
          u.verdict.visible = true;
        }
      } else {
        bins.forEach((x) => {
          x.g.visible = true;
          const r = rain(x, frozen ? 99 : sx - 0.4);
          relabel(x.count, say("count", { g: r.goals, n: r.landed, count: r.goals }), { bg: "rgba(6,8,18,.8)", size: 56, h: 5.4, weight: 800 });
        });
      }
    } else if (b === "verdict") {
      verdictScene(sx);
    } else if (b === "engine") {
      verdictScene(99);
      controls.autoRotate = !opts.reduced && !opts.still && !from;
    } else if (b === "fix" && uA && S1) {
      // the culprit's replay: level with the line, and the move dies
      const fs = fixSpan(S1);
      const s = frozen ? S1.end : Math.min(fs.from + sx * 0.8, fs.to);
      const f = pose(uA, at1, s);
      const r = realAt(Math.min(s, S1.end));
      uA.head.visible = false;
      glow(uA, S1.player, BUG, 0.7);
      ghost.visible = ghostTag.visible = fixTag.visible = fixArrow.visible = s > S1.start;
      const [rx, rz] = [r.pos[S1.player][0] - 52.5, r.pos[S1.player][1] - 34], [fx, fz] = [f.pos[S1.player][0] - 52.5, f.pos[S1.player][1] - 34];
      ghost.position.set(rx, 0, rz);
      // labels stacked apart so the two spots never share one place on screen; a stride apart (a foul,
      // a collision), the fixed label rises high and the real one steps back from goal, each on a stem
      const close = Math.hypot(fx - rx, fz - rz) < 6;
      const [gx, gz] = close ? [rx - 4, rz + 2.5 * Math.sign(rz || 1)] : [rx, rz];
      const fy = close ? 6 : 4.4;
      sized(ghostTag, close ? CLOSE_LABEL : 1);
      sized(fixTag, close ? CLOSE_LABEL : 1);
      ghostTag.position.set(gx, 0.2, gz);
      fixTag.position.set(fx, fy, fz);
      ghostStem.visible = fixStem.visible = close && ghost.visible;
      setLine(ghostStem, [rx, 0.3, rz, gx, 0.3, gz], [0.82, 0.28, 0.28, 0.82, 0.28, 0.28]);
      setLine(fixStem, [fx, 0.6, fz, fx, fy, fz], [0.776, 1, 0.302, 0.776, 1, 0.302]);
      setLine(fixArrow, [rx, 0.5, rz, fx, 0.5, fz], [0.82, 0.28, 0.28, 0.776, 1, 0.302]);
      if (S1.note === "offside" && s >= S1.end - 0.5) {
        const [p, cl] = yellowLine(tr!.j.offsideLine(f) - 52.5, 0.4);
        setLine(offLine, [...p], [...cl]);
        offLine.visible = true;
        const o = S1.offside;
        relabel(offFlag, o ? say("offsideBy", { name: sur(o.player), m: o.by.toFixed(1) }) : say("runOffside"), { color: "#0b1028", bg: "#c6ff4d", size: 30, h: 2.2 });
        offFlag.visible = true;
        const at = o ? f.pos[o.player] : f.ball;
        offFlag.position.set(at[0] - 52.5, 6, at[1] - 34);
      }
    } else if (b === "honest" && a.foul) {
      // a penalty: hold on the foul that gave it away, the fouler lit, the man he fouled ringed
      const { s: fs, by, on } = a.foul;
      const f = pose(real, liveAt, Math.min(fs - 2 + sx * 0.5, fs), false);
      real.pieces.forEach((q, i) => { if (i !== by && i !== on) { q.body.material.color.copy(q.col).multiplyScalar(0.45); q.body.material.emissiveIntensity = 0.05; } });
      glow(real, by, BUG);
      real.pieces[by].t.scale.setScalar(1.2);
      foulRing.visible = true;
      foulRing.material.opacity = 0.7 + 0.3 * Math.sin(performance.now() / 200);
      foulRing.position.set(f.pos[on][0] - 52.5, 0.06, f.pos[on][1] - 34);
      foulTag.visible = true;
      foulTag.position.set(f.pos[by][0] - 52.5, 4.4, f.pos[by][1] - 34);
    } else if (b === "honest") {
      // no defender at fault: hold on the finish, the scorer ringed
      pose(real, realAt, Math.min(a.goalS - 2 + sx * 0.4, a.goalS - 0.8), false);
      scorerRing.visible = true;
      scorerRing.material.opacity = 0.7 + 0.3 * Math.sin(performance.now() / 200);
      glow(real, a.scorer, new THREE.Color("#ffffff"), 0.5);
    }
    if (b !== "engine") controls.autoRotate = false;
    // with reduced motion the boards stop scrolling and the crowd's phones stop flashing
    arena.update({ power: [0, 1, 2, 3].map(floods), presence, dim: dimHouse, t: opts.reduced ? 0 : performance.now() / 1000 });
    studio.material.opacity = 1 - presence;
    studio.visible = presence < 0.99;
    arena.look(camera.position, controls.target);
  }

  // ---------- post: MSAA, bloom, tone mapping, then a vignette and fine grain ----------
  const target = new THREE.WebGLRenderTarget(1, 1, { samples: opts.phone ? 2 : 4, type: THREE.HalfFloatType });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.5, 0.55, 0.82);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  const finish = new ShaderPass({
    uniforms: { tDiffuse: { value: null }, t: { value: 0 } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }",
    fragmentShader: `uniform sampler2D tDiffuse; uniform float t; varying vec2 vUv;
      float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233)) + t) * 43758.5453); }
      void main(){ vec4 c = texture2D(tDiffuse, vUv); vec2 d = vUv - .5; float v = smoothstep(.85, .2, length(d * vec2(1.1, 1.))); c.rgb *= mix(.55, 1., v); c.rgb += (hash(vUv * 1000.) - .5) * .028; gl_FragColor = c; }`,
  });
  composer.addPass(finish);

  // ---------- hover: who is this? ----------
  const v3 = new THREE.Vector3();
  const onMove = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    let best: [number, number, number] | null = null, bd = 20;
    for (const u of [real, uA, uB]) {
      if (!u || !u.g.visible) continue;
      u.pieces.forEach((p, i) => {
        p.t.getWorldPosition(v3).project(camera);
        const x = (v3.x * 0.5 + 0.5) * r.width, y = (-v3.y * 0.5 + 0.5) * r.height;
        const d = Math.hypot(x - (e.clientX - r.left), y - (e.clientY - r.top));
        if (d < bd) { bd = d; best = [i, x, y]; }
      });
    }
    const hit = best as [number, number, number] | null;
    if (!hit) return opts.onHover(null, 0, 0);
    const [i, x, y] = hit;
    const s = suspects.find((q) => q.player === i);
    opts.onHover(`<i style="background:${lab.clubs[i < 11 ? 0 : 1].kit_primary}"></i>#${lab.numbers[i]} ${lab.names[i]}<small>${lab.clubs[i < 11 ? 0 : 1].name}${s ? ` · ${say("suspectTag", { p: Math.round(s.blame) })}` : ""}</small>`, x, y);
  };
  const onLeave = () => opts.onHover(null, 0, 0);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerleave", onLeave);

  let raf = 0, last = performance.now();
  const onVisibility = () => { last = performance.now(); };
  document.addEventListener("visibilitychange", onVisibility);
  const tick = (now: number) => {
    raf = requestAnimationFrame(tick);
    const elapsed = (now - last) / 1000;
    const dt = Math.min(elapsed, 0.1);
    last = now;
    // Camera easing stays bounded, but low frame rates must not slow the match clock.
    // Visibility changes reset the clock, so hidden tabs do not skip through the replay.
    draw(dt, document.hidden ? 0 : elapsed);
    controls.update();
    finish.uniforms.t.value = (now / 1000) % 10;
    camera.layers.set(0);
    composer.render();
    // labels on top, untouched by bloom, tone mapping and grain
    const bg = scene.background;
    scene.background = null;
    renderer.autoClear = false;
    camera.layers.set(1);
    renderer.render(scene, camera);
    renderer.autoClear = true;
    scene.background = bg;
    camera.layers.set(0);
  };
  raf = requestAnimationFrame(tick);

  return {
    show(i, t = 0) {
      const instant = opts.reduced || opts.still;
      from = instant ? null : { cam: camera.position.clone(), at: controls.target.clone(), lay: JSON.parse(JSON.stringify(lay)) };
      step = Math.max(0, Math.min(steps.length - 1, i));
      since = t;
      trans = 0;
      if (instant) {
        const shot = shotOf(step);
        camera.position.set(shot.pos[0], shot.pos[1], shot.pos[2]);
        controls.target.set(shot.at[0], shot.at[1], shot.at[2]);
        lay = JSON.parse(JSON.stringify(layoutOf(beatOf(step))));
      }
      if (opts.mid) {
        // a still partway through the move: the camera and the pitches as they stood at `from`
        const k = Math.max(0, Math.min(steps.length - 1, opts.mid.from)), fs = shotOf(k);
        from = { cam: new THREE.Vector3(...fs.pos), at: new THREE.Vector3(...fs.at), lay: JSON.parse(JSON.stringify(layoutOf(beatOf(k)))) };
        trans = opts.mid.t * 2.4;
      }
    },
    setPlaying(p) {
      // Reduced motion starts paused. An explicit Play must still animate the pitch;
      // otherwise the old renderer said "Pause" while permanently holding a still image.
      if (p && opts.reduced && !motionRequested) { motionRequested = true; since = 0; }
      playing = p;
    },
    setPlanTeam(team) {
      planTeam = team;
    },
    time: () => since,
    resize(width, height, ins) {
      w = Math.max(width, 1);
      h = Math.max(height, 1);
      inset = ins;
      renderer.setSize(w, h, false);
      composer.setSize(w, h);
      bloom.resolution.set(w, h);
      camera.aspect = w / h;
      camera.fov = phone() ? 60 : 40;
      camera.updateProjectionMatrix();
      arena.resize(h, camera.fov);
    },
    dispose() {
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", onVisibility);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
        for (const mat of mats) { (mat as THREE.MeshBasicMaterial).map?.dispose(); mat.dispose(); }
      });
      pitchTex.dispose();
      // what the scene walk above does not reach: the nets' alpha map, the stadium's own textures
      netTex.dispose();
      (arena.group.userData.dispose as () => void)();
      env.dispose();
      pmrem.dispose();
      composer.dispose();
      target.dispose();
      renderer.dispose();
    },
  };
}

export type { Pt };
