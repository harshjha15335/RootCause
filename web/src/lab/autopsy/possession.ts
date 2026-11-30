import type { Pt, Snap } from "../journey/model";
import type { Play } from "./motion";

/** the finish is struck this long before the goal second (the ball is in the net by then) */
export const CONTACT_LEAD_S = 0.4;

const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
const mix = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
/** seconds an unrecorded lay-off takes to reach the next passer */
const HANDOFF_S = 0.6;
/** a pass this long is played in the air */
const LOFT_M = 25;
const inBox = (p: Pt) => p[0] > 88.5 && p[1] > 13.84 && p[1] < 54.16;

/** How high a pass flies at its top: long balls and crosses from wide into the box go up, a
 * metre for every five travelled (2.5 to 9 m); everything else is played along the ground. */
export function loftOf(from: Pt, to: Pt): number {
  const d = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const cross = from[0] > 80 && (from[1] < 16 || from[1] > 52) && inBox(to) && d > 12;
  return d > LOFT_M || cross ? clamp(d / 5, 2.5, 9) : 0;
}

/** Reconstruct touches against the displayed players, not detached raw ball samples.
 * A pass travels to its receiver, stays with that receiver until the next touch, and
 * the finish leaves the displayed scorer. Display-only: source events/stats stay intact.
 */
export function possessionBall(a: Play, players: (s: number) => Snap): (s: number) => Snap {
  const contact = a.goalS - CONTACT_LEAD_S;
  // events are recorded with the home side attacking right; the replay has the scorers attacking right
  const M = (p: Pt): Pt => (a.att ? [105 - p[0], 68 - p[1]] : p);
  const foot = (i: number, s: number): Pt => {
    const p = players(s).pos[i];
    return [Math.min(p[0] + 0.45, 104.5), p[1]];
  };
  // A visible replay can begin midway through a completed pass. Retain the preceding
  // touch instead of falling back to an unattached raw sample until the next pass.
  const actions = a.lab.actions.filter((e) => e.team === a.att && e.s >= Math.max(0, a.moveFrom - 6) && e.s <= a.goalS)
    .sort((x, y) => x.s - y.s);
  const passes = actions.filter((e) => e.type === "pass" && e.outcome === "complete" && e.receiver != null).map((e) => {
    const next = actions.find((n) => n.s > e.s && n.player === e.receiver);
    const until = Math.min(next?.s ?? contact, contact);
    const from = foot(e.player, e.s);
    let duration = Math.max(0.05, until - e.s);
    // Reconcile flight duration with the moving receiver, bounded by its next touch.
    for (let n = 0; n < 4; n++) {
      const to = foot(e.receiver!, e.s + duration);
      duration = clamp(Math.hypot(to[0] - from[0], to[1] - from[1]) / 18, 0.05, Math.max(0.05, until - e.s));
    }
    // A ball played into space ahead of a runner meets him where he gets to it, not where he
    // stood when it was played: the ball never travels back to him and is then carried forward.
    const aim = M(e.to), gap = (t: number) => { const p = foot(e.receiver!, t); return Math.hypot(p[0] - aim[0], p[1] - aim[1]); };
    if (gap(e.s + duration) > 3) {
      for (let t = e.s + duration; t <= until + 1e-6; t += 0.1) if (gap(t) < gap(e.s + duration) - 0.05) duration = t - e.s;
    }
    const to = foot(e.receiver!, e.s + duration);
    return { player: e.player, release: e.s, arrival: e.s + duration, until, receiver: e.receiver!, from, to, loft: loftOf(from, to) };
  }).filter((p) => p.release < contact);
  const strike = foot(a.scorer, contact);
  // where it went in: the shot's own end when the footage gave one (on the goal line), else the
  // post nearer the scorer
  const finish = actions.find((e) => e.type === "shot" && e.s === a.goalS);
  const end = finish ? M(finish.to) : null;
  const line: Pt = [105.05, end && end[0] > 102 ? clamp(end[1], 30.6, 37.4) : clamp(strike[1], 31, 37)];
  const rebound = actions.filter((e) => e.type === "shot" && ["saved", "blocked"].includes(e.outcome ?? "") && e.s < contact && e.s >= a.goalS - 5).slice(-1)[0];
  const reboundFrom = rebound ? foot(rebound.player, rebound.s) : null;
  const saveTime = rebound ? Math.min(rebound.s + 0.65, contact - 0.2) : 0;
  let save: Pt | null = null;
  if (rebound) {
    const f = players(saveTime), keeper = (1 - a.att) * 11;
    const blocker = rebound.outcome === "saved" ? keeper : f.pos.map((_, i) => i)
      .filter((i) => Math.floor(i / 11) !== a.att && i !== keeper)
      .sort((i, j) => Math.hypot(f.pos[i][0] - reboundFrom![0], f.pos[i][1] - reboundFrom![1]) - Math.hypot(f.pos[j][0] - reboundFrom![0], f.pos[j][1] - reboundFrom![1]))[0];
    save = [Math.min(f.pos[blocker][0] - 0.6, 103.5), f.pos[blocker][1]];
  }
  return (s) => {
    const f = players(s);
    if (s >= contact) {
      if (s < a.goalS) {
        const t = clamp((s - contact) / (a.goalS - contact), 0, 1);
        return { ...f, ball: mix(strike, line, t), ballHeight: 0.75 };
      }
      // Let the ball settle into the net, rather than instantly parking at a fixed point.
      return { ...f, ball: [line[0] + 0.65 * (1 - Math.exp(-(s - a.goalS) / 0.22)), line[1]], ballHeight: 0.75 };
    }
    if (rebound && reboundFrom && save && s >= rebound.s) {
      if (s < saveTime) return { ...f, ball: mix(reboundFrom, save, clamp((s - rebound.s) / (saveTime - rebound.s), 0, 1)), ballHeight: 0.75 };
      // A saved/blocked effort stays outside the goal, then returns to the scorer's
      // displayed foot for the rebound finish. It never scores before the final shot.
      const t = clamp((s - saveTime) / (contact - saveTime), 0, 1);
      return { ...f, ball: mix(save, strike, t), ballHeight: 0.75 + 0.35 * Math.sin(Math.PI * t) };
    }
    const pass = passes.filter((p) => p.release <= s && s <= p.until).slice(-1)[0];
    if (!pass) return f;
    if (s >= pass.arrival) {
      // the events skip some lay-offs: when a team-mate plays the next pass, the ball rolls
      // to his foot over the last moments instead of jumping there at his release
      const next = passes.find((p) => p.release > s);
      const from = Math.max(pass.arrival, (next?.release ?? 0) - HANDOFF_S);
      if (next && next.player !== pass.receiver && s >= from) {
        const t = clamp((s - from) / Math.max(next.release - from, 0.05), 0, 1);
        return { ...f, ball: mix(foot(pass.receiver, from), foot(next.player, next.release), t), ballHeight: 0.75 };
      }
      return { ...f, ball: foot(pass.receiver, s), ballHeight: 0.75 };
    }
    const t = clamp((s - pass.release) / (pass.arrival - pass.release), 0, 1);
    // in the air the ball keeps its pace and drops onto the receiver in an arc
    if (pass.loft) return { ...f, ball: mix(pass.from, pass.to, t), ballHeight: 0.75 + pass.loft * Math.sin(Math.PI * t) };
    // Monotone cushioning at the receiving foot: never overshoot an empty spot and stop.
    const eased = t + t * t - t * t * t;
    return { ...f, ball: mix(pass.from, pass.to, eased), ballHeight: 0.75 };
  };
}

/** where a ball met in the air is played on from: a header */
const HEAD_M = 2.4;

/** `bound`: the flight ends at the next touch (not at a pace of its own); `owned`: a completed pass
 * of the attack's, which possessionBall already carries foot to foot and lofts itself */
export type Flight = { release: number; arrival: number; loft: number; h0: number; h1: number; from: Pt; to: Pt; bound: boolean; owned: boolean };

/** The ball's flights in a move, read from its events, either side's: long balls and crosses go up
 * (loftOf), and a pass played from where and when a lofted ball comes down is a header, so that ball
 * comes down to head height and the header leaves from there, going up again (a headed clearance). */
export function flightsOf(a: Play): Flight[] {
  const M = (p: Pt): Pt => (a.att ? [105 - p[0], 68 - p[1]] : p);
  const actions = a.lab.actions.filter((e) => e.s >= Math.max(0, a.moveFrom - 6) && e.s <= a.goalS)
    .sort((x, y) => x.s - y.s);
  const flights: Flight[] = actions.filter((e) => e.type === "pass").map((e) => {
    const from = M(e.from), to = M(e.to), d = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const next = actions.find((n) => n.s > e.s);
    // flies until the next touch; with none close behind (a clearance before a stoppage), at a
    // clearance's pace, never until whatever happens a minute later
    const bound = !!next && next.s - e.s <= 4;
    // a cross finished first time (a header at goal) is met at the moment the finish is struck,
    // possessionBall's `contact`, and at head height, not on the grass a moment later
    const finished = bound && next!.type === "shot" && next!.s === a.goalS;
    const arrival = finished ? a.goalS - CONTACT_LEAD_S : bound ? next!.s : e.s + Math.max(0.8, d / 14);
    const owned = e.team === a.att && e.outcome === "complete" && e.receiver != null;
    const loft = loftOf(from, to);
    return { release: e.s, arrival, loft, h0: 0.75, h1: finished && loft ? HEAD_M : 0.75, from, to, bound, owned };
  });
  for (const f of flights) {
    if (!f.loft) continue;
    const on = flights.find((g) => g !== f && Math.abs(g.release - f.arrival) < 0.05 && Math.hypot(g.from[0] - f.to[0], g.from[1] - f.to[1]) < 3);
    if (!on) continue;
    f.h1 = on.h0 = HEAD_M;
    // a header goes up: a headed clearance climbs and hangs (over the bar, out of the box), longer in
    // the air than its distance alone would give, unless someone plays it again first
    on.loft = Math.max(on.loft, 4);
    if (!on.bound) on.arrival = Math.max(on.arrival, on.release + 1 + Math.hypot(on.to[0] - on.from[0], on.to[1] - on.from[1]) / 12);
  }
  return flights.filter((f) => f.loft > 0);
}

/** Lifts a picture's ball off the ground through the move's flights (flightsOf), keeping any height
 * it has of its own (a header's finish). Every step's picture goes through it, so a ball in the air
 * in one step is in the air in all of them. A fixed replay ends at its own last frame: `until` drops
 * the flights that start after it, which would only bounce a still ball on the spot. */
export function airborne(a: Play, display: (s: number) => Snap, until = Infinity, loose = false): (s: number) => Snap {
  // `loose`: only the flights possessionBall does not carry (a cross cut out, a clearance)
  const flights = flightsOf(a).filter((f) => f.release < until && !(loose && f.owned));
  return (s) => {
    const f = display(s), fl = flights.find((q) => q.release <= s && s < q.arrival);
    if (!fl) return f;
    const t = (s - fl.release) / (fl.arrival - fl.release);
    const h = fl.h0 + (fl.h1 - fl.h0) * t + fl.loft * Math.sin(Math.PI * t);
    return { ...f, ballHeight: Math.max(f.ballHeight ?? 0.75, h) };
  };
}
