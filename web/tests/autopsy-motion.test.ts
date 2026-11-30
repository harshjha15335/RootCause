import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Analysis } from "../src/api/analysis";
import { buildAutopsy, formationGroups, goalsOf } from "../src/lab/autopsy/model";
import { frameAt, loadLab } from "../src/lab/data";
import { goalFrame } from "../src/lab/journey/model";
import { goalType, teamMotion } from "../src/lab/autopsy/motion";
import { ballPath, onFoot } from "../src/lab/autopsy/ball";
import type { Evidence } from "../src/api/types";

const id = "wlb-msb-2023-11-12";
const base = `public/showcase/${id}/`;
const fetchFile = (async (url: string) => {
  const bytes = readFileSync(url);
  return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), json: async () => JSON.parse(bytes.toString()) };
}) as unknown as typeof fetch;

const lab = await loadLab(id, base, fetchFile);

describe("Autopsy goal motion", () => {
  it("aligns away event endpoints with tracking in both halves", () => {
    expect(lab.actions.find((a) => a.s === 2727 && a.type === "shot")?.from).toEqual([9.5, 38.8]);
    expect(lab.actions.find((a) => a.s === 3211 && a.type === "shot")?.from).toEqual([1, 36.7]);
  });

  it("preserves recorded player positions instead of snapping them to event locations", () => {
    const bytes = readFileSync(`${base}tracking.bin`);
    const original = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    for (const s of [2725, 2726, 2727]) {
      for (let i = 0; i < 22; i++) {
        const k = s * 49 + 2 + i * 2;
        expect(frameAt(lab, s).pos[i]).toEqual([original[k] / 10, original[k + 1] / 10]);
      }
    }
  });

  it("does not launch a player across the pitch during the 45:27 goal", () => {
    for (let s = 2723; s < 2727; s += 0.1) {
      const a = frameAt(lab, s), b = frameAt(lab, s + 0.1);
      for (let i = 0; i < 22; i++) {
        expect(Math.hypot(b.pos[i][0] - a.pos[i][0], b.pos[i][1] - a.pos[i][1])).toBeLessThan(1.2);
      }
    }
  });

  it("keeps the delivery and finish continuous, with only the ball crossing into the net", () => {
    const { frame } = goalFrame(lab, 2727, 1);
    for (const boundary of [2726, 2726.6, 2727]) {
      const before = frame(boundary - 0.0001), after = frame(boundary + 0.0001);
      expect(Math.hypot(after.ball[0] - before.ball[0], after.ball[1] - before.ball[1])).toBeLessThan(0.02);
    }
    expect(frame(2727).ball[0]).toBeGreaterThan(105);
    expect(frame(2727.6)).toEqual(frame(2727));
  });

  it("draws each formation unit separately, in pitch-width order", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === 2727)!;
    const autopsy = buildAutopsy(lab, goal, null, {}, analyses)!;
    // Keepers stay at their own ends; imported placeholder shapes put them near midfield.
    expect(autopsy.plan.shape[11][0]).toBeLessThan(20);
    expect(autopsy.plan.shape[0][0]).toBeGreaterThan(85);
    for (const team of [0, 1] as const) {
      formationGroups(autopsy.plan, team).forEach((group, unit) => {
        for (let k = 0; k < group.length; k++) {
          const player = group[k];
          expect(Math.floor(player / 11)).toBe(team);
          expect(autopsy.plan.unit[player]).toBe(["def", "mid", "att"][unit]);
          if (k) expect(autopsy.plan.shape[player][1]).toBeGreaterThanOrEqual(autopsy.plan.shape[group[k - 1]][1]);
        }
      });
    }
  });

  it("shows the recorded A7 delivery and A4 header rather than an unrelated scorer or dribble", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === 2727)!;
    const autopsy = buildAutopsy(lab, goal, null, {}, analyses)!;
    const pass = lab.actions.find((a) => a.s === 2726 && a.type === "pass")!;
    expect(pass.player).toBe(17); // A7: Bernaro Silven
    expect(pass.receiver).toBe(14); // A4: M. Akendo
    expect(autopsy.scorer).toBe(pass.receiver);
    expect(autopsy.chance?.honest?.kind).toBe("corner_header");
    const contact = autopsy.frame(2726.6);
    expect(Math.hypot(contact.ball[0] - contact.pos[14][0], contact.ball[1] - contact.pos[14][1])).toBeLessThan(1);
    expect(autopsy.frame(2726.3).ballHeight).toBeGreaterThan(contact.ballHeight!);
    expect(contact.ballHeight).toBeCloseTo(1.8);
    expect(autopsy.frame(2727).ballHeight).toBeCloseTo(0.75);
    for (const t of [2726, 2726.6, 2727]) {
      const before = autopsy.frame(t - 0.0001).ballHeight ?? 0.75;
      expect(Math.abs((autopsy.frame(t + 0.0001).ballHeight ?? 0.75) - before)).toBeLessThan(0.01);
    }
  });

  it("moves all 22 players during the replay, with controlled off-ball speed and deterministic scrubbing", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === 2727)!;
    const autopsy = buildAutopsy(lab, goal, null, {}, analyses)!;
    const replay = teamMotion(autopsy);
    const first = replay(autopsy.moveFrom), finish = replay(autopsy.goalS);
    for (let i = 0; i < 22; i++) {
      expect(Math.hypot(finish.pos[i][0] - first.pos[i][0], finish.pos[i][1] - first.pos[i][1])).toBeGreaterThan(0.05);
    }
    for (let s = autopsy.moveFrom; s < autopsy.goalS; s += 0.1) {
      const frame = replay(s), next = replay(s + 0.1);
      for (let i = 0; i < 22; i++) {
        expect(Math.hypot(next.pos[i][0] - frame.pos[i][0], next.pos[i][1] - frame.pos[i][1])).toBeLessThan(1.2);
      }
    }
    replay(autopsy.moveFrom);
    expect(replay(autopsy.goalS)).toEqual(finish);
    // measured from the footage: the ball ends in the net
    expect(finish.ball[0]).toBeGreaterThan(104);
  });

  it.each([
    ["penalty", "penalty"], ["corner_header", "corner"], ["direct_free_kick", "freeKick"],
    ["indirect-freekick", "freeKick"], ["set_piece", "setPiece"], ["open_play_tap_in", "openPlay"],
    ["sliding_finish", "openPlay"], ["rebound_tap_in", "openPlay"], ["deflected_long_shot", "openPlay"],
    [undefined, "unknown"], ["unclassified", "unknown"],
  ])("classifies recorded goal kind %s as %s without guessing", (kind, expected) => {
    expect(goalType(kind)).toBe(expected);
  });

  it("keeps off-ball runs visible in the actual seven-second replay for all eight goals", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const replays = JSON.parse(readFileSync(`${base}replays.json`, "utf8"));
    const traces = readdirSync(`${base}traces`).map((name) => JSON.parse(readFileSync(`${base}traces/${name}`, "utf8")) as Evidence);
    const goals = goalsOf(lab, traces);
    expect(goals).toHaveLength(8);
    for (const goal of goals) {
      const ev = traces.find((e) => e.goal_id === goal.id) ?? null;
      const a = buildAutopsy(lab, goal, ev, replays[goal.id] ?? {}, analyses)!;
      const live = teamMotion(a), start = Math.max(a.moveFrom, a.goalS - 7);
      let before = live(start);
      const travel = Array(22).fill(0);
      for (let s = start + 0.1; s <= a.goalS; s += 0.1) {
        const f = live(s);
        f.pos.forEach((p, i) => {
          const delta = Math.hypot(p[0] - before.pos[i][0], p[1] - before.pos[i][1]);
          expect(delta, `${goal.id} player ${i} jumped`).toBeLessThan(1.2);
          travel[i] += delta;
        });
        before = f;
      }
      travel.forEach((distance, i) => {
        const keeper = i % 11 === 0;
        const penalty = goalType(a.chance?.honest?.kind) === "penalty";
        expect(distance, `${goal.id}: ${lab.names[i]} appears frozen`).toBeGreaterThan(penalty ? 0.15 : keeper ? 0.3 : 1.5);
      });
    }
  });

  it("puts Goal 2's recorded scorer at the reconstructed corner finish", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === 1704)!;
    const a = buildAutopsy(lab, goal, null, {}, analyses)!;
    const f = teamMotion(a)(a.goalS);
    // H5 is the recorded scorer; the imported tracking had put this finish on H4.
    expect(a.scorer).toBe(4);
    expect(Math.hypot(f.pos[4][0] - 99.8, f.pos[4][1] - 41.5)).toBeLessThan(0.5);
  });

  it("plays the 28:24 corner as filmed, not the stock set-up", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === 1704)!;
    const a = buildAutopsy(lab, goal, null, {}, analyses)!;
    const live = teamMotion(a);
    // Silva waits on the edge of the box beside Disasi, then runs in to head it
    const before = live(1699).pos[4], header = live(1703).pos[4];
    expect(Math.hypot(before[0] - 91.7, before[1] - 31.5)).toBeLessThan(1.5);
    expect(Math.hypot(header[0] - 99.3, header[1] - 42.6)).toBeLessThan(1.5);
  });

  it("plays the 45:27 recycled corner as filmed", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === 2727)!;
    const a = buildAutopsy(lab, goal, null, {}, analyses)!;
    const live = teamMotion(a);
    // Akanji (A4) is in the box with Bernardo's cross on its way, as the high replay has him
    const keys = JSON.parse(readFileSync("tools/source/wlb-msb-2023-11-12/footage/wlb-msb-2023-11-12-g4.keys.json", "utf8")).players.A4 as number[][];
    const k = keys.find((r) => r[0] === 2725)!;
    const p = live(2725).pos[14];
    expect(Math.hypot(p[0] - k[1], p[1] - k[2])).toBeLessThan(1.5);
  });

  it.skip.each([2727])("crowds the box and marks runners in the %s corner (stock set-up; no corner here uses it now)", (second) => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === second)!;
    const a = buildAutopsy(lab, goal, null, {}, analyses)!;
    const live = teamMotion(a);
    for (const t of [second - 6, second - 2, second - 0.4]) {
      const f = live(t);
      const inBox = (i: number) => i % 11 !== 0 && f.pos[i][0] >= 88.5 && f.pos[i][0] <= 105 && f.pos[i][1] >= 13.84 && f.pos[i][1] <= 54.16;
      expect(f.pos.filter((_, i) => Math.floor(i / 11) === a.def && inBox(i))).toHaveLength(8);
      expect(f.pos.filter((_, i) => Math.floor(i / 11) === a.att && inBox(i))).toHaveLength(6);
      expect(f.pos[a.def * 11][0]).toBeGreaterThan(102);
      expect(f.pos[a.att * 11][0]).toBeLessThan(10);
    }
  });

  it("keeps the 53:31 passes at the receiving player's feet instead of parking ahead", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === 3211)!;
    const a = buildAutopsy(lab, goal, null, {}, analyses)!;
    const replay = teamMotion(a);
    for (const [t, receiver] of [[3203.7, 18], [3207.7, 19], [3209.98, 18], [3210.6, 21]]) {
      const f = replay(t);
      expect(Math.hypot(f.ball[0] - f.pos[receiver][0], f.ball[1] - f.pos[receiver][1])).toBeLessThan(1);
    }
    // the 3208 ball is played into space ahead of the runner: it only ever travels forward to meet him
    for (let t = 3208; t < 3210; t += 0.1) expect(replay(t + 0.1).ball[0]).toBeGreaterThanOrEqual(replay(t).ball[0] - 0.01);
    for (const t of [3204, 3208, 3210, 3210.6, 3211]) {
      const p = replay(t - 0.0001).ball, q = replay(t + 0.0001).ball;
      expect(Math.hypot(q[0] - p[0], q[1] - p[1]), `Ball jumped at ${t}`).toBeLessThan(0.05);
    }
    const early = replay(3211.05).ball[0], later = replay(3211.2).ball[0], settled = replay(3212).ball[0];
    expect(early).toBeGreaterThan(105);
    expect(later).toBeGreaterThan(early);
    expect(settled).toBeGreaterThan(later);
    expect(settled).toBeLessThan(106);
    // Net travel decelerates instead of stopping abruptly at the goal timestamp.
    expect(replay(3211.1).ball[0] - replay(3211).ball[0]).toBeGreaterThan(replay(3211.5).ball[0] - replay(3211.4).ball[0]);
  });

  it("shows a save and rebound before Jaxsen's 73:25 finish, without a premature goal", () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    const goal = goalsOf(lab, []).find((g) => g.s === 4405)!;
    const a = buildAutopsy(lab, goal, null, {}, analyses)!;
    const replay = teamMotion(a);
    expect(lab.actions.find((e) => e.s === 4403 && e.type === "shot")?.outcome).toBe("saved");
    // a save falling to a team-mate is judged like a pass: Jaxsen is onside when Gallavan shoots
    const shotAt = a.frame(4403), line = shotAt.pos.slice(11, 22).map((p) => p[0]).sort((x, y) => y - x)[1];
    expect(shotAt.pos[8][0]).toBeLessThan(line);
    const start = replay(4403), saved = replay(4403.65), returned = replay(4404.2), touch = replay(4404.6);
    expect(saved.ball[0]).toBeGreaterThan(start.ball[0]);
    expect(returned.ball[0]).toBeLessThan(saved.ball[0]);
    expect(Math.hypot(touch.ball[0] - touch.pos[a.scorer][0], touch.ball[1] - touch.pos[a.scorer][1])).toBeLessThan(1);
    for (let s = 4403; s < 4404.6; s += 0.05) expect(replay(s).ball[0]).toBeLessThan(105);
    for (const t of [4403, 4403.65, 4404.6, 4405]) {
      const p = replay(t - 0.0001).ball, q = replay(t + 0.0001).ball;
      expect(Math.hypot(q[0] - p[0], q[1] - p[1]), `Rebound jumped at ${t}`).toBeLessThan(0.05);
    }
    expect(replay(4405).ball[0]).toBeGreaterThan(105);
  });

  // the ball as drawn, and its streak: one frame (1/60 s of match time) apart, for all eight goals
  const drawn = () => {
    const analyses = { [id]: JSON.parse(readFileSync(`${base}analysis.json`, "utf8")) as Analysis };
    return goalsOf(lab, []).map((g) => {
      const a = buildAutopsy(lab, g, null, {}, analyses)!;
      return { a, path: ballPath(onFoot(teamMotion(a), a.att)) };
    });
  };

  it("draws the ball's streak through the same points every frame, so it never shivers", () => {
    for (const { a, path } of drawn()) {
      for (let s = a.moveFrom + 3; s < a.endS; s += 0.37) {
        const before = path.trail(s, 2.5), after = path.trail(s + 1 / 60, 2.5);
        const seen = new Set(before.slice(0, -1).map((q) => q.p.join()));
        // every streak point but the ball itself (and the one it just passed) was drawn the frame before
        for (const q of after.slice(1, -2)) expect(seen.has(q.p.join()), `${a.id} streak moved at ${s.toFixed(2)}`).toBe(true);
        expect(after[after.length - 1].p).toEqual(path.at(s + 1 / 60));
      }
    }
  });

  it("glides the ball through the 1 Hz tracking's turns instead of jumping round them", () => {
    for (const { a, path } of drawn()) {
      let p = path.at(a.moveFrom);
      for (let s = a.moveFrom + 1 / 60; s < a.endS + 1; s += 1 / 60) {
        const q = path.at(s);
        // the hardest strike in the match is ~55 m/s: under a metre a frame; the old ball jumped 3.5 m
        expect(Math.hypot(q[0] - p[0], q[1] - p[1]), `${a.id} ball jumped at ${s.toFixed(2)}`).toBeLessThan(1);
        p = q;
      }
    }
  });
});
