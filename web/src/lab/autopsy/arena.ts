import * as THREE from "three";

/**
 * The stadium around the Autopsy's pitch: two tiers of seats on a rounded-rectangle footprint, a
 * crowd in them, a cantilevered roof whose leading edge carries the floodlight banks, and LED boards
 * round the pitch. It replaces a plain lathed bowl that read as an empty oval from close up, and four
 * corner pylons that stood outside it. Everything here is decoration: nothing reads it.
 *
 * Coordinates are the stage's: metres, the pitch centred on the origin, x along its length, y up.
 */
export type Arena = {
  group: THREE.Group;
  /** the floodlight banks' power, 0 to 1 each (north, east, south, west, as the stands face the
   * pitch): the goal step switches them on one by one. `presence` fades the whole stadium out for
   * the side-by-side pitches; `dim` takes the house lights down for the verdict; `t` is seconds. */
  update(o: { power: readonly number[]; presence: number; dim: number; t: number }): void;
  /** the point under the roof a spotlight on (x, z) would come from */
  lampOver(x: number, z: number): THREE.Vector3;
  /** pixels per metre at one metre's depth, for the crowd's point sizes */
  resize(heightPx: number, fovDeg: number): void;
  /** where the camera is and what it looks at: the stretch of stand between them dissolves */
  look(cam: THREE.Vector3, aim: THREE.Vector3): void;
};

type Opts = {
  phone: boolean; pr: number; home: THREE.Color; away: THREE.Color; boardFont: string; logoFont: string;
  /** the big screens in the far corners: the score after this goal, and who scored it when */
  screen: { score: string; line: string };
};

/** a corner screen's picture: the score large, the goal's clock and scorer under it, on black */
function screenTexture(score: string, line: string, logoFont: string, boardFont: string) {
  const c = document.createElement("canvas");
  c.width = 1024;
  c.height = 448;
  const g = c.getContext("2d")!;
  const bg = g.createLinearGradient(0, 0, 0, 448);
  bg.addColorStop(0, "#0b1440");
  bg.addColorStop(1, "#040716");
  g.fillStyle = bg;
  g.fillRect(0, 0, 1024, 448);
  g.textAlign = "center";
  g.textBaseline = "middle";
  const fit = (s: string, weight: number, px: number, face: string, max: number) => {
    g.font = `${weight} ${px}px ${face}`;
    const w = g.measureText(s).width;
    if (w > max) g.font = `${weight} ${Math.floor((px * max) / w)}px ${face}`;
  };
  fit(score, 900, 170, logoFont, 940);
  g.fillStyle = "#ffffff";
  g.fillText(score, 512, 190);
  g.fillStyle = "#c6ff4d";
  g.fillRect(412, 300, 200, 6);
  fit(line.toUpperCase(), 700, 58, boardFont, 900);
  g.fillStyle = "#dfe6ff";
  g.fillText(line.toUpperCase(), 512, 372);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// the stands' front edge: half-length, half-width and corner radius of a rounded rectangle
const A0 = 63, B0 = 45, R0 = 14;
// the roof's leading edge stands this far in from the stands' front edge, at this height
const TIP_D = 2, TIP_Y = 27.5;

type Sample = { x: number; z: number; nx: number; nz: number; s: number };
/** points round the rounded rectangle (A, B, R), each with its outward normal and the distance along
 * the loop; a parallel curve `d` outside is the same samples moved d along their normals */
function loop(A: number, B: number, R: number, step: number): Sample[] {
  const out: Sample[] = [];
  const centres: [number, number][] = [[A - R, B - R], [-(A - R), B - R], [-(A - R), -(B - R)], [A - R, -(B - R)]];
  let s = 0, px = A, pz = B - R;
  const push = (x: number, z: number, nx: number, nz: number) => {
    s += Math.hypot(x - px, z - pz);
    px = x; pz = z;
    out.push({ x, z, nx, nz, s });
  };
  for (let k = 0; k < 4; k++) {
    const [cx, cz] = centres[k], a0 = (k * Math.PI) / 2;
    const arcN = Math.max(4, Math.ceil(((Math.PI / 2) * R) / step));
    for (let j = 0; j < arcN; j++) {
      const a = a0 + (j / arcN) * (Math.PI / 2);
      push(cx + R * Math.cos(a), cz + R * Math.sin(a), Math.cos(a), Math.sin(a));
    }
    const a1 = a0 + Math.PI / 2, [ex, ez] = centres[(k + 1) % 4];
    const sx = cx + R * Math.cos(a1), sz = cz + R * Math.sin(a1), tx = ex + R * Math.cos(a1), tz = ez + R * Math.sin(a1);
    const len = Math.hypot(tx - sx, tz - sz), n = Math.max(1, Math.ceil(len / step));
    for (let j = 0; j < n; j++) push(sx + ((tx - sx) * j) / n, sz + ((tz - sz) * j) / n, Math.cos(a1), Math.sin(a1));
  }
  return out;
}

/** which floodlight bank lights a point of the loop: 0 north (+z), 1 east (+x), 2 south, 3 west */
const bankOf = (x: number, z: number) => {
  const a = Math.atan2(z / B0, x / A0);
  return a > Math.PI / 4 && a <= (3 * Math.PI) / 4 ? 0 : a > -Math.PI / 4 && a <= Math.PI / 4 ? 1 : a > -(3 * Math.PI) / 4 && a <= -Math.PI / 4 ? 2 : 3;
};

type Seg = { a: [number, number]; b: [number, number]; col: THREE.Color; row?: number };

/** The cutaway: the stretch of stand on the camera's side of the pitch dissolves, the way broadcast
 * graphics cut the near stand away, over a short band so it reads as a clean section. Its alpha goes
 * to coverage (the stage renders with MSAA), so the stand stays solid, keeps writing depth and never
 * sorts badly; what is nearly gone is dropped outright. It only bites while the camera is low enough
 * for that stand to hide the pitch. */
const cut = { cam: { value: new THREE.Vector3() }, aim: { value: new THREE.Vector3() }, k: { value: 0 } };
const CUT_FS = `
varying vec3 vCutW;
uniform vec3 uCam;
uniform vec3 uAim;
uniform float uCut;
`;
function cutaway<M extends THREE.Material>(m: M): M {
  m.alphaToCoverage = true;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uCam = cut.cam;
    sh.uniforms.uAim = cut.aim;
    sh.uniforms.uCut = cut.k;
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", `#include <common>
varying vec3 vCutW;`)
      .replace("#include <project_vertex>", `#include <project_vertex>
{ vec4 cw = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
  cw = instanceMatrix * cw;
#endif
  vCutW = (modelMatrix * cw).xyz; }`);
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", `#include <common>
${CUT_FS}`)
      .replace("void main() {", `void main() {
  vec2 cu = uCam.xz - uAim.xz;
  float side = dot(vCutW.xz - uAim.xz, cu / max(length(cu), 1e-3));
  float keepA = 1. - uCut * smoothstep(24., 34., side);
  if (keepA < 0.06) discard;`)
      .replace("#include <dithering_fragment>", `#include <dithering_fragment>
  gl_FragColor.a *= keepA;`);
  };
  return m;
}

/** the stands' cross-section, from the front wall at the pitch out to the back wall: a lower tier of
 * 14 rows, a fascia, an upper tier of 18 steeper rows */
function profile(seat: THREE.Color, riser: THREE.Color, wall: THREE.Color, fascia: THREE.Color): { segs: Seg[]; rows: [number, number][] } {
  const segs: Seg[] = [], rows: [number, number][] = [];
  let d = 0, y = 0;
  const go = (nd: number, ny: number, col: THREE.Color, row?: number) => { segs.push({ a: [d, y], b: [nd, ny], col, row }); d = nd; y = ny; };
  go(0, 1.3, wall);
  for (let r = 0; r < 14; r++) {
    go(d, y + 0.4, riser);
    rows.push([d + 0.42, y]);
    go(d + 0.82, y, seat, r);
  }
  go(d, y + 3.4, fascia);
  go(d + 0.6, y, wall);
  for (let r = 0; r < 18; r++) {
    go(d, y + 0.52, riser);
    rows.push([d + 0.42, y]);
    go(d + 0.84, y, seat, 14 + r);
  }
  go(d, 25.5, wall);
  return { segs, rows };
}

/** a ring of quads: each profile segment swept round the loop, with its own colour per vertex */
function sweep(samples: Sample[], segs: Seg[], tint?: (smp: Sample, seg: Seg) => THREE.Color) {
  const pos: number[] = [], col: number[] = [];
  const at = (smp: Sample, p: [number, number]) => [smp.x + smp.nx * p[0], p[1], smp.z + smp.nz * p[0]];
  for (let i = 0; i < samples.length; i++) {
    const s0 = samples[i], s1 = samples[(i + 1) % samples.length];
    for (const seg of segs) {
      const c = tint ? tint(s0, seg) : seg.col;
      const q = [at(s0, seg.a), at(s1, seg.a), at(s1, seg.b), at(s0, seg.b)];
      for (const k of [0, 2, 1, 0, 3, 2]) { pos.push(...q[k]); col.push(c.r, c.g, c.b); }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
}

/** the LED boards' loop of text: the site's name and the page's, white on deep blue, lime between */
function boardTexture(logoFont: string, boardFont: string) {
  const c = document.createElement("canvas");
  c.width = 2048;
  c.height = 64;
  const g = c.getContext("2d")!;
  const grd = g.createLinearGradient(0, 0, 0, 64);
  grd.addColorStop(0, "#0a1b5c");
  grd.addColorStop(1, "#050c33");
  g.fillStyle = grd;
  g.fillRect(0, 0, 2048, 64);
  g.textBaseline = "middle";
  const words: [string, string, string][] = [["ROOT CAUSE", logoFont, "#ffffff"], ["•", boardFont, "#c6ff4d"], ["GOAL AUTOPSY", boardFont, "#dfe6ff"], ["•", boardFont, "#c6ff4d"]];
  let x = 24;
  while (x < 2048) {
    for (const [w, f, colr] of words) {
      g.font = `800 34px ${f}`;
      g.fillStyle = colr;
      g.fillText(w, x, 34);
      x += g.measureText(w).width + 34;
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.anisotropy = 8;
  return t;
}

const CROWD_VS = `
attribute float phase;
attribute vec3 tone;
uniform float t, opacity, scale, cap, uCut;
uniform vec3 uCam, uAim;
varying vec3 vC;
varying float vA;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.);
  vec3 w = (modelMatrix * vec4(position, 1.)).xyz;
  vec2 cu = uCam.xz - uAim.xz;
  float cutA = 1. - uCut * smoothstep(24., 34., dot(w.xz - uAim.xz, cu / max(length(cu), 1e-3)));
  gl_Position = projectionMatrix * mv;
  // now and then a phone camera flashes somewhere in the crowd
  float flash = pow(max(0., sin(t * 0.6 + phase * 37.0)), 90.) * step(0.975, fract(phase * 13.7));
  vC = tone + vec3(flash * 1.4);
  vA = opacity * cutA;
  gl_PointSize = clamp(0.36 * scale / -mv.z, 1., cap) * (1. + flash * 0.6);
}`;
const CROWD_FS = `
varying vec3 vC;
varying float vA;
void main() {
  float r = length(gl_PointCoord - .5);
  if (r > .5) discard;
  gl_FragColor = vec4(vC * vA * smoothstep(.5, .15, r), 1.);
}`;

export function buildArena(o: Opts): Arena {
  const group = new THREE.Group();
  const disposables: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(x: T) => { disposables.push(x); return x; };
  group.userData.dispose = () => disposables.forEach((x) => x.dispose());

  // ---- the surround: a dark apron under and round the pitch, out to the stands ----
  const apron = new THREE.Mesh(keep(new THREE.PlaneGeometry(2 * A0 + 6, 2 * B0 + 6).rotateX(-Math.PI / 2)), keep(new THREE.MeshStandardMaterial({ color: 0x0a1712, roughness: 1, transparent: true })));
  apron.position.y = -0.03;
  apron.receiveShadow = true;
  // fading, it is drawn before the pitches over it, never across them
  apron.renderOrder = -20;
  group.add(apron);

  // ---- the stands ----
  const front = loop(A0, B0, R0, 3);
  const seat = new THREE.Color("#22346e"), riser = new THREE.Color("#0c1226"), wall = new THREE.Color("#121826"), fascia = new THREE.Color("#0b0f1a");
  const { segs, rows } = profile(seat, riser, wall, fascia);
  // rows alternate a shade, and the seating changes tone section by section, as real stands do
  const shade = new THREE.Color();
  const standsMat = keep(cutaway(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.05, transparent: true, side: THREE.DoubleSide })));
  const stands = new THREE.Mesh(keep(sweep(front, segs, (smp, seg) => {
    if (seg.row == null) return seg.col;
    const section = Math.floor(smp.s / 22) % 3;
    return shade.copy(seg.col).multiplyScalar((seg.row % 2 ? 0.86 : 1) * [1, 0.93, 1.06][section]);
  })), standsMat);
  group.add(stands);

  // the fascia between the tiers carries a ribbon of light all the way round
  const lowerTop = segs.find((sg) => sg.col === fascia)!;
  const ribbonY = lowerTop.a[1] + 1.1, ribbonD = lowerTop.a[0] - 0.05;
  const ribbonMat = keep(cutaway(new THREE.MeshBasicMaterial({ color: new THREE.Color("#4a66ff").multiplyScalar(1.05), transparent: true, side: THREE.DoubleSide })));
  const ribbon = new THREE.Mesh(keep(sweep(front, [{ a: [ribbonD, ribbonY], b: [ribbonD, ribbonY + 0.38], col: new THREE.Color(1, 1, 1) }])), ribbonMat);
  group.add(ribbon);

  // ---- the crowd: a point of light per fan, home colours round three sides, away in one end ----
  const people = o.phone ? 9000 : 22000;
  const cpos = new Float32Array(people * 3), ctone = new Float32Array(people * 3), cphase = new Float32Array(people);
  const total = front[front.length - 1].s;
  const skin = [new THREE.Color("#3a2c26"), new THREE.Color("#2a211d"), new THREE.Color("#4a3a30")];
  const homeTone = o.home.clone().lerp(new THREE.Color("#ffffff"), 0.15), awayTone = o.away.clone().lerp(new THREE.Color("#ffffff"), 0.1);
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < people; i++) {
    const s = rnd() * total;
    let k = front.findIndex((p) => p.s >= s);
    if (k < 0) k = front.length - 1;
    const a = front[Math.max(0, k - 1)], b = front[k], u = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
    const x = a.x + (b.x - a.x) * u, z = a.z + (b.z - a.z) * u, nx = a.nx + (b.nx - a.nx) * u, nz = a.nz + (b.nz - a.nz) * u;
    const nn = Math.hypot(nx, nz) || 1;
    const [d, y] = rows[Math.floor(rnd() * rows.length)];
    cpos.set([x + (nx / nn) * (d + (rnd() - 0.5) * 0.3), y + 0.55 + rnd() * 0.15, z + (nz / nn) * (d + (rnd() - 0.5) * 0.3)], i * 3);
    // the away end is the west stand behind the goal; everyone else is home, in shirts or coats
    const away = x < -(A0 - R0) && Math.abs(z) < B0 - R0 + 4;
    const shirt = rnd() < 0.55;
    const c = shirt ? (away ? awayTone : homeTone) : skin[Math.floor(rnd() * skin.length)];
    const b2 = 0.1 + rnd() * 0.22;
    ctone.set([c.r * b2, c.g * b2, c.b * b2], i * 3);
    cphase[i] = rnd();
  }
  const cg = keep(new THREE.BufferGeometry());
  cg.setAttribute("position", new THREE.BufferAttribute(cpos, 3));
  cg.setAttribute("tone", new THREE.BufferAttribute(ctone, 3));
  cg.setAttribute("phase", new THREE.BufferAttribute(cphase, 1));
  const crowdMat = keep(new THREE.ShaderMaterial({
    vertexShader: CROWD_VS, fragmentShader: CROWD_FS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { t: { value: 0 }, opacity: { value: 1 }, scale: { value: 1000 }, cap: { value: 3.2 * o.pr }, uCut: cut.k, uCam: cut.cam, uAim: cut.aim },
  }));
  const crowd = new THREE.Points(cg, crowdMat);
  crowd.frustumCulled = false;
  group.add(crowd);

  // ---- the roof: a thin canopy cantilevered from behind the top row out over the seats ----
  const backD = segs[segs.length - 1].a[0];
  const roofMat = keep(cutaway(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35, transparent: true, side: THREE.DoubleSide })));
  const under = new THREE.Color("#0d1220"), top = new THREE.Color("#1b2233"), edge = new THREE.Color("#2a3350");
  const rib = new THREE.Color("#141a29"), roofTop: Seg = { a: [TIP_D, TIP_Y + 1.1], b: [backD + 0.4, 26.1], col: top };
  const roof = new THREE.Mesh(keep(sweep(front, [
    { a: [backD + 0.4, 24.6], b: [TIP_D, TIP_Y], col: under },
    { a: [TIP_D, TIP_Y], b: [TIP_D, TIP_Y + 1.1], col: edge },
    roofTop,
    { a: [backD + 0.4, 26.1], b: [backD + 0.4, 23.6], col: edge },
  ], (smp, seg) => (seg === roofTop && Math.floor(smp.s / 6) % 2 ? rib : seg.col))), roofMat);
  group.add(roof);
  const outerMat = keep(cutaway(new THREE.MeshBasicMaterial({ color: new THREE.Color("#6f84ff").multiplyScalar(0.7), transparent: true, side: THREE.DoubleSide })));
  group.add(new THREE.Mesh(keep(sweep(front, [{ a: [backD + 0.42, 25.2], b: [backD + 0.42, 25.45], col: new THREE.Color(1, 1, 1) }])), outerMat));
  // the roof's leading edge glows faintly, so the stadium's outline reads against the night sky
  const rimMat = keep(cutaway(new THREE.MeshBasicMaterial({ color: new THREE.Color("#8fa2ff").multiplyScalar(0.9), transparent: true, side: THREE.DoubleSide })));
  group.add(new THREE.Mesh(keep(sweep(front, [{ a: [TIP_D - 0.02, TIP_Y + 0.85], b: [TIP_D - 0.02, TIP_Y + 1.05], col: new THREE.Color(1, 1, 1) }])), rimMat));

  // ---- the floodlights: banks of lamps along the roof's leading edge, angled down at the pitch ----
  const lampGeo = keep(new THREE.BoxGeometry(1.5, 0.75, 0.35));
  const lampMats = [0, 1, 2, 3].map(() => keep(cutaway(new THREE.MeshBasicMaterial({ color: new THREE.Color(0, 0, 0), transparent: true }))));
  const banks: THREE.Vector3[][] = [[], [], [], []];
  const lampLoop = loop(A0 + TIP_D + 0.2, B0 + TIP_D + 0.2, R0 + TIP_D + 0.2, o.phone ? 6 : 4);
  for (const p of lampLoop) banks[bankOf(p.x, p.z)].push(new THREE.Vector3(p.x - p.nx * 0.5, TIP_Y - 0.5, p.z - p.nz * 0.5));
  const lamps = banks.map((pts, k) => {
    const m = new THREE.InstancedMesh(lampGeo, lampMats[k], pts.length);
    const dummy = new THREE.Object3D();
    pts.forEach((p, i) => {
      dummy.position.copy(p);
      dummy.lookAt(0, 0, 0);
      dummy.updateMatrix();
      m.setMatrixAt(i, dummy.matrix);
    });
    m.frustumCulled = false;
    group.add(m);
    return m;
  });
  const LAMP = new THREE.Color("#fff4e0").multiplyScalar(2.6);
  // and the light itself: one wide spot per bank, from the middle of its edge onto the pitch
  const spots = [[0, B0], [A0, 0], [0, -B0], [-A0, 0]].map(([x, z]) => {
    const sp = new THREE.SpotLight(0xfff0d4, 0, 0, 0.95, 0.85, 0);
    sp.position.set(x * 1.05, TIP_Y, z * 1.05);
    sp.target.position.set(x * 0.15, 0, z * 0.15);
    group.add(sp, sp.target);
    return sp;
  });

  // ---- the LED boards round the pitch, their text scrolling slowly ----
  const boardTex = keep(boardTexture(o.logoFont, o.boardFont));
  const boardLoop = loop(57.6, 38.8, 5, 2);
  const boardLen = boardLoop[boardLoop.length - 1].s;
  const reps = Math.round(boardLen / 30);
  boardTex.repeat.set(reps, 1);
  const bpos: number[] = [], buv: number[] = [];
  for (let i = 0; i < boardLoop.length; i++) {
    const a = boardLoop[i], b = boardLoop[(i + 1) % boardLoop.length];
    const ua = a.s / boardLen, ub = i + 1 === boardLoop.length ? 1 : b.s / boardLen;
    const q = [[a.x, 0.02, a.z, ua, 0], [b.x, 0.02, b.z, ub, 0], [b.x, 0.95, b.z, ub, 1], [a.x, 0.95, a.z, ua, 1]];
    for (const k of [0, 1, 2, 0, 2, 3]) { bpos.push(q[k][0], q[k][1], q[k][2]); buv.push(q[k][3], q[k][4]); }
  }
  const bg = keep(new THREE.BufferGeometry());
  bg.setAttribute("position", new THREE.Float32BufferAttribute(bpos, 3));
  bg.setAttribute("uv", new THREE.Float32BufferAttribute(buv, 2));
  const boardMat = keep(new THREE.MeshBasicMaterial({ map: boardTex, color: new THREE.Color(1, 1, 1).multiplyScalar(0.95), transparent: true, side: THREE.DoubleSide }));
  const boards = new THREE.Mesh(bg, boardMat);
  group.add(boards);
  // their dark backs and tops, so they read as boards and not as a ribbon in the air
  const boardBack = new THREE.Mesh(keep(sweep(boardLoop, [
    { a: [0.02, 0.95], b: [0.28, 0.95], col: new THREE.Color("#10141f") },
    { a: [0.28, 0.95], b: [0.28, 0], col: new THREE.Color("#0b0e16") },
  ])), keep(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, transparent: true, side: THREE.DoubleSide })));
  group.add(boardBack);

  // ---- the city round the stadium: street and window lights scattered out into the night ----
  const nCity = o.phone ? 1200 : 2600;
  const cityPos = new Float32Array(nCity * 3), cityCol = new Float32Array(nCity * 3);
  const sodium = new THREE.Color("#ffb066"), lamp = new THREE.Color("#fff3df"), cool = new THREE.Color("#a9b8ff");
  for (let i = 0; i < nCity; i++) {
    const r = 140 + Math.pow(rnd(), 0.7) * 800, a = rnd() * Math.PI * 2;
    cityPos.set([Math.cos(a) * r * 1.15, rnd() < 0.85 ? 0.5 : 4 + rnd() * 30, Math.sin(a) * r], i * 3);
    const c = rnd() < 0.55 ? sodium : rnd() < 0.7 ? lamp : cool, k = 0.25 + rnd() * 0.6;
    cityCol.set([c.r * k, c.g * k, c.b * k], i * 3);
  }
  const cityG = keep(new THREE.BufferGeometry());
  cityG.setAttribute("position", new THREE.BufferAttribute(cityPos, 3));
  cityG.setAttribute("color", new THREE.BufferAttribute(cityCol, 3));
  const cityMat = keep(new THREE.PointsMaterial({ size: 2.2 * o.pr, sizeAttenuation: false, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  group.add(new THREE.Points(cityG, cityMat));

  // ---- the dugouts: two benches under curved glass canopies on the far touchline ----
  const benchMat = keep(new THREE.MeshStandardMaterial({ color: 0x121829, roughness: 0.7, transparent: true }));
  const canopyMat = keep(new THREE.MeshStandardMaterial({ color: "#b3c3ff", emissive: "#3a4fb8", emissiveIntensity: 0.25, roughness: 0.15, metalness: 0.3, transparent: true, opacity: 0.32, side: THREE.DoubleSide, depthWrite: false }));
  const benchGeo = keep(new THREE.BoxGeometry(7.6, 0.55, 1.0));
  const canopyGeo = keep(new THREE.CylinderGeometry(1.2, 1.2, 8, 24, 1, true, Math.PI * 0.3, Math.PI * 0.85).rotateZ(Math.PI / 2));
  for (const x of [-9, 9]) {
    const bench = new THREE.Mesh(benchGeo, benchMat);
    bench.position.set(x, 0.28, -41.2);
    const canopy = new THREE.Mesh(canopyGeo, canopyMat);
    canopy.position.set(x, 0.15, -40.8);
    group.add(bench, canopy);
  }

  // ---- the big screens, hung under the roof in the two far corners ----
  const screenTex = keep(screenTexture(o.screen.score, o.screen.line, o.logoFont, o.boardFont));
  const screenMat = keep(cutaway(new THREE.MeshBasicMaterial({ map: screenTex, transparent: true })));
  const frameMat = keep(cutaway(new THREE.MeshStandardMaterial({ color: 0x0a0d16, roughness: 0.6, metalness: 0.4, transparent: true })));
  const screenGeo = keep(new THREE.PlaneGeometry(15, 6.56)), frameGeo = keep(new THREE.BoxGeometry(15.8, 7.3, 0.6));
  for (const sx of [1, -1]) {
    const k = Math.SQRT1_2, d = R0 + 24;
    const at = new THREE.Vector3(sx * (A0 - R0 + k * d), 21, -(B0 - R0 + k * d));
    const screen = new THREE.Mesh(screenGeo, screenMat), frame = new THREE.Mesh(frameGeo, frameMat);
    for (const m of [frame, screen]) { m.position.copy(at); m.lookAt(0, 8, 0); }
    screen.position.addScaledVector(new THREE.Vector3(-at.x, 0, -at.z).normalize(), 0.32);
    group.add(frame, screen);
  }

  const fading: THREE.Material[] = [apron.material as THREE.Material, standsMat, roofMat, boardBack.material as THREE.Material, benchMat, frameMat];
  return {
    group,
    update({ power, presence, dim, t }) {
      group.visible = presence > 0.01;
      if (!group.visible) return;
      const solid = presence > 0.99;
      for (const m of fading) {
        m.opacity = presence;
        // fully there, the stadium is drawn solid: big transparent meshes sort badly against the pitch
        // (a solid material compiles with its alpha forced to 1: flipping it needs a fresh shader)
        if (m.transparent === solid) { m.transparent = !solid; m.depthWrite = solid; m.needsUpdate = true; }
      }
      const house = 1 - dim;
      lamps.forEach((_, k) => {
        const p = (power[k] ?? 1) * presence;
        lampMats[k].color.copy(LAMP).multiplyScalar(0.06 + 0.94 * p * (0.45 + 0.55 * house));
        lampMats[k].opacity = presence;
        spots[k].intensity = 0.55 * (power[k] ?? 1) * house * presence;
      });
      ribbonMat.opacity = rimMat.opacity = outerMat.opacity = presence * (0.35 + 0.65 * house);
      cityMat.opacity = presence;
      canopyMat.opacity = 0.32 * presence;
      screenMat.opacity = presence;
      boardMat.opacity = presence * (0.4 + 0.6 * house);
      boardTex.offset.x = (t * 0.012) % 1;
      crowdMat.uniforms.t.value = t;
      crowdMat.uniforms.opacity.value = presence * (0.5 + 0.5 * house);
    },
    lampOver(x, z) {
      // the nearest point of the roof's leading edge, pulled a little in towards the pitch
      let best = lampLoop[0], bd = Infinity;
      for (const p of lampLoop) { const d = Math.hypot(p.x - x, p.z - z); if (d < bd) { bd = d; best = p; } }
      return new THREE.Vector3(best.x - best.nx * 1.5, TIP_Y - 0.6, best.z - best.nz * 1.5);
    },
    look(cam, aim) {
      cut.cam.value.copy(cam);
      cut.aim.value.copy(aim);
      // only a low camera needs the near stand out of its way; from high up the bowl stays whole
      const u = Math.min(Math.max((cam.y - 58) / 40, 0), 1);
      cut.k.value = 1 - u * u * (3 - 2 * u);
    },
    resize(heightPx, fovDeg) {
      crowdMat.uniforms.scale.value = (heightPx * o.pr) / (2 * Math.tan((fovDeg * Math.PI) / 360));
      crowdMat.uniforms.cap.value = 3.2 * o.pr;
    },
  };
}
