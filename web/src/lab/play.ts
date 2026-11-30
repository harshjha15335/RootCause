import { loftOf } from "./autopsy/possession";
import { ballPath } from "./autopsy/ball";
import { PX, PY, frameAt, playerAt, rawBallAt, type Action, type Frame, type Lab } from "./data";
import { feet } from "./feet";

/**
 * Who has the ball, and where it is, at any moment of the match, read from the events instead of
 * guessed from the tracking. The tracking's own carrier column is "the nearest player", which is an
 * opponent more than a quarter of the time and the home keeper whenever the ball is in the air; and
 * its ball is one point a second, which never quite meets a foot.
 *
 * Here a completed pass flies from the passer's feet to the receiver's, who keeps it at his feet
 * until his next touch; a misplaced pass flies to where it went and is loose until someone plays
 * it; a shot goes at goal. Long balls and crosses leave the ground, and a ball played from where a
 * cross comes down is a header. Where the events go quiet (a stoppage) or disagree with the
 * recorded ball, the recorded ball wins. Display only. Home attacks toward x = 105 throughout.
 */
type Pt = [number, number];
const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
const clamp01 = (x: number) => clamp(x, 0, 1);
const smooth = (x: number) => { const u = clamp01(x); return u * u * (3 - 2 * u); };
const mix = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const teamOf = (i: number) => (i < 11 ? 0 : 1);
const HEAD_M = 2.2;

type Touch = {
  t: number;
  a: Action;
  kind: "pass" | "loose" | "shot" | "hold";
  /** when the ball arrives (a pass, a shot), and where a loose ball or a shot goes */
  end: number;
  to: Pt;
  loft: number;
  h0: number;
  h1: number;
  /** a loose ball met by the next touch's player where it comes down */
  met: boolean;
};

export type Leg = { from: Pt; to: Pt; team: 0 | 1; done: boolean; shot: boolean; carry: boolean };
export type Play = {
  /** the tracking frame with the ball, its height and its carrier put right */
  frame(t: number): Frame;
  /** the passes and carries of the possession in progress, as drawn: foot to foot */
  chain(t: number): Leg[];
};

export function matchPlay(lab: Lab): Play {
  const pos = (i: number, t: number) => playerAt(lab, t, i);
  const foot = (i: number, t: number): Pt => {
    const p = pos(i, t), q = pos(i, t - 0.3);
    return feet(p, [(p[0] - q[0]) / 0.3, (p[1] - q[1]) / 0.3], teamOf(i) === 0 ? 1 : -1, 1.0);
  };
  // long balls are judged in the passing side's own attacking-right frame
  const own = (p: Pt, team: number): Pt => (team === 0 ? p : [PX - p[0], PY - p[1]]);

  const acts = lab.actions
    .filter((a) => a.type === "pass" || a.type === "shot" || a.type === "carry" || (a.type === "duel" && a.outcome === "won"))
    .sort((x, y) => x.s - y.s);
  const touches: Touch[] = [];
  acts.forEach((a, k) => {
    // touches in the same second happen one after another, not at once
    let n = 0;
    while (k - n - 1 >= 0 && acts[k - n - 1].s === a.s) n++;
    touches.push({ t: a.s + Math.min(n * 0.45, 0.9), a, kind: "hold", end: 0, to: [0, 0], loft: 0, h0: 0, h1: 0, met: false });
  });
  touches.forEach((x, k) => {
    const a = x.a, next = touches[k + 1], until = next ? next.t : x.t + 4;
    const from = foot(a.player, x.t);
    if (a.type === "pass" && a.outcome === "complete" && a.receiver != null) {
      let dur = 0.6;
      for (let n = 0; n < 3; n++) dur = clamp(dist(from, foot(a.receiver, x.t + dur)) / 18, 0.25, Math.max(0.25, until - x.t - 0.05));
      x.kind = "pass";
      x.end = x.t + dur;
      x.loft = loftOf(own(from, a.team), own(foot(a.receiver, x.end), a.team));
    } else if (a.type === "pass") {
      x.kind = "loose";
      x.to = a.to;
      const d = dist(from, a.to);
      // met where it comes down: it flies until that touch
      x.met = !!next && next.t - x.t <= 4 && dist(a.to, pos(next.a.player, next.t)) < 4;
      x.end = x.met ? next!.t : x.t + clamp(d / 16, 0.4, Math.max(0.4, Math.min(3, until - x.t)));
      x.loft = loftOf(own(from, a.team), own(a.to, a.team));
    } else if (a.type === "shot") {
      x.kind = "shot";
      const gx = a.team === 0 ? PX : 0, into = a.team === 0 ? 1 : -1;
      // a goal goes where the footage put it when the shot's end is on the goal line, else the near post
      const known = a.outcome === "goal" && Math.abs(a.to[0] - gx) < 3;
      const y = a.outcome === "off_target" ? PY / 2 + (from[1] >= PY / 2 ? 5.6 : -5.6) : known ? clamp(a.to[1], 30.6, 37.4) : clamp(from[1], 31.2, 36.8);
      x.to = a.outcome === "goal" ? [gx + into * 1, y] : a.outcome === "off_target" ? [gx + into * 2.5, y] : [gx - into * 1.2, y];
      x.end = x.t + clamp(dist(from, x.to) / 26, 0.3, 0.9);
    }
  });
  // a ball played from where a lofted one comes down is headed: down to head height, and up again
  touches.forEach((x, k) => {
    const next = touches[k + 1];
    if (!x.loft || !next || Math.abs(next.t - x.end) > 0.06 || (next.kind !== "pass" && next.kind !== "loose" && next.kind !== "shot")) return;
    x.h1 = next.h0 = HEAD_M;
    if (next.kind === "loose") next.loft = Math.max(next.loft, 4);
  });

  const index = (t: number) => {
    let lo = 0, hi = touches.length - 1, k = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (touches[m].t <= t) { k = m; lo = m + 1; } else hi = m - 1;
    }
    return k;
  };

  type Ball = { p: Pt; h: number; carrier: number };
  const ballAt = (t: number): Ball => {
    const raw = rawBallAt(lab, t);
    const k = index(t);
    if (k < 0) return { p: raw, h: 0, carrier: -1 };
    const x = touches[k], a = x.a, next = touches[k + 1];
    const arc = (u: number) => x.h0 + (x.h1 - x.h0) * u + x.loft * Math.sin(Math.PI * u);
    let out: Ball;
    if (x.kind === "pass" && t < x.end) {
      const u = clamp01((t - x.t) / (x.end - x.t));
      // on the ground it is cushioned into the receiving foot; in the air it keeps its pace
      const e = x.loft ? u : u + u * u - u * u * u;
      out = { p: mix(foot(a.player, x.t), foot(a.receiver!, x.end), e), h: arc(u), carrier: a.receiver! };
    } else if (x.kind === "loose" || x.kind === "shot") {
      const u = clamp01((t - x.t) / (x.end - x.t));
      const to = x.met && next ? pos(next.a.player, next.t) : x.to;
      const fly = mix(foot(a.player, x.t), to, u);
      // once it has landed it is nobody's: the recorded ball takes over (a goal stays in the net)
      const w = x.kind === "shot" && a.outcome === "goal" ? smooth((t - x.end - 3) / 1.5) : smooth((t - x.end) / 1);
      out = { p: t < x.end ? fly : mix(x.to, raw, w), h: t < x.end ? arc(u) : 0, carrier: -1 };
    } else {
      // at the feet of whoever has it: the receiver of the pass, or the man who carried or won it
      const who = x.kind === "pass" ? a.receiver! : a.player;
      const at = foot(who, t);
      // the events and the recorded ball agree on who has it, or the recorded ball wins (it gets
      // a moment to catch up: recorded, a pass takes whole seconds to arrive)
      const since = t - (x.kind === "pass" ? x.end : x.t);
      const gap = dist(raw, pos(who, t));
      // ...and when it does win, the ball leaves his feet at a pass's pace, not in a blink
      const w = Math.max(clamp01((7 - gap) / 3), 1 - smooth((since - 2.5) / clamp(gap / 14, 1, 3)));
      out = { p: mix(raw, at, w), h: 0, carrier: w > 0.5 ? who : -1 };
    }
    // the events skip some lay-offs: the ball rolls to the next man over the last moments
    if (next && !(x.kind === "loose" && x.met) && t >= x.end) {
      const q = next.a.player;
      if (out.carrier !== q) {
        // at a pass's pace: a ball with further to go sets off sooner, it never teleports
        const target = foot(q, next.t);
        const lead = clamp(dist(out.p, target) / 16, out.carrier >= 0 && teamOf(out.carrier) === teamOf(q) ? 0.6 : 0.4, Math.max(0.4, next.t - x.end));
        const w = smooth((t - (next.t - lead)) / lead);
        if (w > 0) out = { p: mix(out.p, target, w), h: out.h * (1 - w), carrier: w > 0.5 ? q : out.carrier };
      }
    }
    // where the events are silent (they skip long stretches), the ball is still someone's: the
    // nearest man of the side in possession, never an opponent standing beside him
    if (out.carrier < 0 && out.h < 0.3 && !((x.kind === "loose" || x.kind === "shot") && t < x.end + 0.5)) {
      const team = lab.poss[Math.min(Math.max(Math.floor(t), 0), lab.poss.length - 1)];
      let who = -1, gap = 3;
      for (let i = team * 11; i < team * 11 + 11; i++) {
        const d = dist(pos(i, t), out.p);
        if (d < gap) { gap = d; who = i; }
      }
      if (who >= 0) {
        const w = clamp01((3 - gap) / 1.2);
        out = { p: mix(out.p, foot(who, t), w), h: 0, carrier: w > 0.5 ? who : -1 };
      }
    }
    return out;
  };

  // drawn smooth, like the Autopsy's ball: read on a fixed grid of time and eased through its corners
  const path = ballPath((s) => {
    const b = ballAt(s);
    return { ball: b.p, pos: [], ballHeight: 0.75 + b.h };
  });

  return {
    frame(t) {
      const f = frameAt(lab, t), b = ballAt(t), [x, y, h] = path.at(t);
      const s = Math.min(Math.max(Math.floor(t), 0), lab.poss.length - 1);
      return { ...f, ball: [x, y], ballH: Math.max(0, h - 0.75), carrier: b.carrier, team: b.carrier >= 0 ? (teamOf(b.carrier) as 0 | 1) : (lab.poss[s] as 0 | 1) };
    },
    chain(t) {
      const s = Math.min(Math.max(Math.floor(t), 0), lab.poss.length - 1);
      const start = lab.possStart[s], team = lab.poss[s];
      const legs: Leg[] = [];
      // the move in hand: the last 20 seconds of it, not every pass since the ball was won
      let k0 = index(Math.max(start, t - 20) - 0.01) + 1;
      if (k0 < 0) k0 = 0;
      for (let k = k0; k < touches.length && touches[k].t <= t; k++) {
        const x = touches[k], a = x.a;
        if (a.team !== team) continue;
        const from = foot(a.player, x.t);
        // a carry: from where he took the ball to where he played it
        const prev = legs[legs.length - 1];
        if (prev && !prev.shot && dist(prev.to, from) > 2.5) legs.push({ from: prev.to, to: from, team: team as 0 | 1, done: true, shot: false, carry: true });
        if (x.kind === "hold") continue;
        const u = clamp01((t - x.t) / Math.max(x.end - x.t, 0.01));
        const to = x.kind === "pass" ? foot(a.receiver!, x.end) : x.met && touches[k + 1] ? pos(touches[k + 1].a.player, touches[k + 1].t) : x.to;
        legs.push({ from, to: mix(from, to, u), team: team as 0 | 1, done: x.kind === "pass", shot: x.kind === "shot", carry: false });
      }
      return legs;
    },
  };
}
