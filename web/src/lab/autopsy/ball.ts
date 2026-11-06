import { feet } from "../feet";
import type { Pt, Snap } from "../journey/model";

const clamp01 = (u: number) => Math.min(Math.max(u, 0), 1);

/** how far either side of a moment the run under the ball is read (s): 1 Hz tracking turns at every
 * whole second, and a shorter look swung the ball round a carrier at each turn */
const LOOK_S = 0.3;

/**
 * A ball on the ground beside a player is at his feet, ahead of him as he runs, never trailing.
 * Carried means moving with him: a pass or a shot going past a player is left alone, and with two
 * players at the ball it stays where it is rather than flicking between their feet. A ball running
 * towards the goal the defenders defend (x = 105) is never theirs: a defender alongside the carrier
 * is marking him, and nobody dribbles at his own goal in these moves.
 */
export function onFoot(at: (s: number) => Snap, att: 0 | 1) {
  return (s: number): Snap => {
    const f = at(s), b = f.ball;
    if ((f.ballHeight ?? 0.75) > 1.2) return f;
    const was = at(s - LOOK_S), will = at(s + LOOK_S);
    const forward = (will.ball[0] - was.ball[0]) / (2 * LOOK_S) > 1;
    let who = -1, gap = Infinity, next = Infinity;
    f.pos.forEach((p, i) => {
      if (forward && Math.floor(i / 11) !== att) return;
      const d = Math.hypot(p[0] - b[0], p[1] - b[1]);
      if (d < gap) { next = gap; gap = d; who = i; } else if (d < next) next = d;
    });
    if (gap >= 1.6) return f;
    const p = f.pos[who];
    const v: Pt = [(will.pos[who][0] - was.pos[who][0]) / (2 * LOOK_S), (will.pos[who][1] - was.pos[who][1]) / (2 * LOOK_S)];
    const rel = Math.hypot((will.ball[0] - was.ball[0]) / (2 * LOOK_S) - v[0], (will.ball[1] - was.ball[1]) / (2 * LOOK_S) - v[1]);
    const k = clamp01((1.6 - gap) / 0.6) * clamp01((4 - rel) / 2) * clamp01((next - gap - 0.5) / 1);
    if (k === 0) return f;
    const to = feet(p, v, Math.floor(who / 11) === att ? 1 : -1, 1.2);
    return { ...f, ball: [b[0] + (to[0] - b[0]) * k, b[1] + (to[1] - b[1]) * k] };
  };
}

/** the grid the drawn ball is read on (s), and the half-width of the smoothing over it (s) */
export const BALL_STEP = 0.04;
const HALF_S = 0.3;
const R = Math.ceil(HALF_S / BALL_STEP);
/** a smooth bump that falls to zero at ±HALF_S, so taps enter and leave the window without a jolt */
const weight = (d: number) => { const u = d / HALF_S; return u * u >= 1 ? 0 : (1 - u * u) ** 2; };

/** x, y and height of the ball */
export type BallPoint = [number, number, number];

export type BallPath = {
  /** the ball as drawn at match second s */
  at(s: number): BallPoint;
  /** its streak: fixed grid points over the last `len` seconds, oldest first, ending on the ball;
   * each with its age in seconds */
  trail(s: number, len: number): { p: BallPoint; age: number }[];
};

/**
 * The ball as drawn, and its streak. The path is read on a fixed grid of match time and smoothed
 * over ±0.3 s, so a streak never re-samples itself as the clock moves (it used to, and shivered at
 * every corner) and the ball glides through the 1 Hz tracking's turns instead of jolting round them.
 * Display only: nothing measured or replayed reads it.
 */
export function ballPath(at: (s: number) => Snap): BallPath {
  const raw = new Map<number, BallPoint>();
  const rawAt = (n: number): BallPoint => {
    let v = raw.get(n);
    if (!v) {
      const f = at(n * BALL_STEP);
      v = [f.ball[0], f.ball[1], f.ballHeight ?? 0.75];
      raw.set(n, v);
    }
    return v;
  };
  // centred at c grid steps (fractional): the weighted mean of the raw grid points around it
  const smooth = (c: number): BallPoint => {
    let x = 0, y = 0, h = 0, w = 0;
    for (let n = Math.ceil(c - R); n <= Math.floor(c + R); n++) {
      const k = weight((n - c) * BALL_STEP);
      if (!k) continue;
      const v = rawAt(n);
      x += v[0] * k; y += v[1] * k; h += v[2] * k; w += k;
    }
    return [x / w, y / w, h / w];
  };
  const grid = new Map<number, BallPoint>();
  const gridAt = (n: number) => {
    let v = grid.get(n);
    if (!v) { v = smooth(n); grid.set(n, v); }
    return v;
  };
  return {
    at: (s) => smooth(s / BALL_STEP),
    trail(s, len) {
      const out: { p: BallPoint; age: number }[] = [];
      const last = Math.floor(s / BALL_STEP - 1e-9);
      for (let n = Math.ceil((s - len) / BALL_STEP); n <= last; n++) out.push({ p: gridAt(n), age: s - n * BALL_STEP });
      out.push({ p: smooth(s / BALL_STEP), age: 0 });
      return out;
    },
  };
}
