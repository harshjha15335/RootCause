"""Off-ball movement, offside calls and counterfactual blame for an imported showcase match.

The imported fixture only moves the ball and the players who touch it; everyone else stands on
a formation slot for the whole match. That makes back lines that never step up or drop, so
attackers end up metres offside and "mistakes" can't be seen. This module rebuilds every other
player's path second by second with the engine's off-ball model (engine/movement.py, weights
from config/weights.yaml): a block that shifts with the ball, a back four that holds one line,
man-marking near goal, pressing, and attackers off the ball who stay onside. The fixture's
planted mistakes are applied the way the engine applies them.

Everything the Autopsy reports is then measured from these positions:
- every completed pass in a goal's build-up is checked for offside (a goal with an offside pass
  is called back and not blamed on a defender);
- suspects are defenders out of line or off their runner at a pass or the shot;
- each suspect's fix is replayed TRIALS times against the recorded attack (the defence is
  re-simulated with fresh noise, the attack keeps its recorded runs and luck), and blame is
  each fix's share of the goals prevented.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import yaml

ROOT = Path(__file__).resolve().parents[2]
W = yaml.safe_load((ROOT / "config" / "weights.yaml").read_text(encoding="utf-8"))["movement"]

PX, PY = 105.0, 68.0
STRIDE = 49
DEF = (1, 2, 3, 4)  # RB, LB, RCB, LCB: the back four, as in engine/pitch.py
LINE_HEIGHT = (0.42, 0.40)  # highest line each side holds (fraction of pitch from own goal)
PRESSERS, PRESS_RADIUS_M = 2, 15.0
SPRINT_MPS = 7.5  # a marker tracking a runner
MAX_MPS = 9.5  # no displayed player covers more than this in one second
LEAD_S = 10  # a player due on the ball sets off for his touch this many seconds ahead
CARRY_MPS = 8.0  # a ball moving faster than this between touches is a pass, not a carry
MARK_GAP_M = 2.5  # a marker stands this far goal-side of his man
PRESS_GAP_M = 1.5  # the first presser stops this far goal-side of the ball; the next covers further back
COVER_GAP_M = 5.0
MIN_GAP_M = 2.6  # no two players closer than this (centre to centre), except two in a recorded duel
TRIALS = 200
OFFSIDE_TOL_M = 1.0  # 1 Hz positions with ~0.35 m noise: smaller margins are too close to call
LATE_GAP_M = 4.0  # deeper than this behind his back four's median = out of line (debugger/chain.py)
LOST_MARK_M = 3.0  # further than this from his runner at a pass or the shot = lost him
MIN_PREVENTED = 3  # a fix that prevents fewer goals than this explains nothing


def attack_dir(team: int, period: int) -> float:
    """+1 if the team attacks towards x = 105."""
    return 1.0 if (team == 0) == (period == 1) else -1.0


def depth(x, d: float):
    """0 = own goal line, 1 = opponent goal line."""
    return x / PX if d > 0 else 1.0 - x / PX


def to_pitch(u, v, d: float) -> np.ndarray:
    if d > 0:
        return np.stack([u * PX, v * PY], axis=-1)
    return np.stack([(1.0 - u) * PX, (1.0 - v) * PY], axis=-1)


def clock(s: int) -> str:
    return f"{s // 60}:{s % 60:02d}"


@dataclass
class Source:
    ball: np.ndarray  # (S, 2)
    pos: np.ndarray  # (S, 22, 2)
    poss: np.ndarray  # (S,)
    carrier: np.ndarray  # (S,)
    period: np.ndarray  # (S,)

    @classmethod
    def decode(cls, raw: np.ndarray) -> Source:
        r = raw.astype(float)
        return cls(
            r[:, 0:2] / 10.0,
            r[:, 2:46].reshape(-1, 22, 2) / 10.0,
            raw[:, 46].astype(int),
            raw[:, 47].astype(int),
            raw[:, 48].astype(int),
        )

    def encode(self, pos: np.ndarray) -> np.ndarray:
        out = np.zeros((len(self.ball), STRIDE), dtype="<i2")
        out[:, 0:2] = np.round(self.ball * 10)
        out[:, 2:46] = np.round(pos.reshape(len(pos), -1) * 10)
        out[:, 46], out[:, 47], out[:, 48] = self.poss, self.carrier, self.period
        return out


@dataclass(frozen=True)
class Event:
    s: int
    type: str
    team: int
    player: int
    receiver: int | None
    origin: tuple[float, float]  # tracking frame
    end: tuple[float, float]
    outcome: str
    xg: float | None


def read_events(rows: list, src: Source) -> list[Event]:
    """events.json rows are in the acting team's attacking-right frame; convert to tracking."""
    out = []
    for s, typ, team, player, rec, fx, fy, tx, ty, outcome, xg, _ in rows:
        flip = attack_dir(team, int(src.period[min(s, len(src.period) - 1)])) < 0
        f = (lambda x, y: (PX - x, PY - y)) if flip else (lambda x, y: (x, y))
        out.append(Event(s, typ, team, player, rec, f(fx, fy), f(tx, ty), outcome, xg))
    return out


Pins = dict[int, dict[int, tuple[float, float]]]  # second -> {player: where he must be}


def touch_pins(src: Source, events: list[Event]) -> Pins:
    """Where the event data puts each player on the ball.

    The fixture's tracking slots often disagree with the events (a header by H5 while H4's slot
    runs to the near post), but the events and the ball path agree. So the players on the ball
    are placed from the events: the passer, shooter or dueller at the event spot, a receiver at
    the pass's end once the ball gets there, and a player running with the ball on the ball
    until his next touch. Everyone else is left to the off-ball model.
    """
    S = len(src.ball)
    out: Pins = {}

    def pin(s: int, i: int, xy) -> None:
        if 0 <= s < S:
            out.setdefault(s, {})[i] = (float(xy[0]), float(xy[1]))

    evs = sorted(events, key=lambda e: e.s)
    for k, e in enumerate(evs):
        pin(e.s, e.player, e.origin)
        if e.type == "duel" and e.receiver is not None:
            pin(e.s, e.receiver, (e.origin[0] + 1.8, e.origin[1]))
        if e.type != "pass" or e.receiver is None or e.receiver // 11 != e.team:
            continue
        nxt = next((n for n in evs[k + 1 :] if n.s > e.s), None)
        stop = nxt.s if nxt is not None and nxt.s - e.s <= 15 else e.s + 2
        arrive = next(
            (s for s in range(e.s + 1, stop + 1) if math.hypot(*(src.ball[min(s, S - 1)] - np.array(e.end))) < 3.0),
            min(e.s + 1, stop),
        )
        pin(arrive, e.receiver, e.end)
        # he runs with the ball until the next recorded touch (his own, a team-mate's he lays it
        # off to, or the opponent who wins it); the events don't record every carry
        for s in range(arrive + 1, stop):
            if math.hypot(*(src.ball[s] - src.ball[s - 1])) > CARRY_MPS:
                break  # the ball is faster than a man can run with it: an unrecorded pass
            pin(s, e.receiver, src.ball[s])
    return out


@dataclass(frozen=True)
class Override:
    """A mistake or a fix on one player for a stretch of seconds (engine/movement.py names)."""

    player: int
    kind: str  # LATE_STEP_UP | MARKING_LOST (mistakes) | HOLD_LINE | FORCE_MARK (fixes)
    from_s: int
    to_s: int
    metres: float = 5.0
    target: int | None = None  # FORCE_MARK / MARKING_LOST: the attacker


def formation_slots(src: Source) -> dict[tuple[int, int], np.ndarray]:
    """Each player's slot in his team's frame (u depth, v width), from the fixture's resting positions."""
    out = {}
    for p in (1, 2):
        m = src.period == p
        for t in (0, 1):
            d = attack_dir(t, p)
            xy = np.median(src.pos[m][:, t * 11 : t * 11 + 11], axis=0)
            u = depth(xy[:, 0], d)
            v = xy[:, 1] / PY if d > 0 else 1.0 - xy[:, 1] / PY
            o = u[1:]
            u = u.copy()
            u[1:] = 0.45 + (o - o.mean()) * (0.7 / max(float(o.max() - o.min()), 1e-6))
            out[t, p] = np.stack([u, v], axis=1)
    return out


def offside_depth(pos: np.ndarray, att: int, period: int, ball_x: float) -> float:
    """Offside line in the attacking team's frame: second-last opponent, never behind the ball or halfway."""
    d = attack_dir(att, period)
    u = depth(pos[(1 - att) * 11 : (1 - att) * 11 + 11, 0], d)
    return max(float(np.partition(u, -2)[-2]), depth(ball_x, d), 0.5)


def pairs(pos: np.ndarray, defending: int) -> dict[int, int]:
    """Greedy nearest marker for each attacking outfield player: {attacker: defender}."""
    di = np.arange(defending * 11 + 1, defending * 11 + 11)
    ai = np.arange((1 - defending) * 11 + 1, (1 - defending) * 11 + 11)
    gap = np.hypot(*(pos[di][:, None, :] - pos[ai][None, :, :]).transpose(2, 0, 1))
    out, used_d = {}, set()
    for flat in np.argsort(gap, axis=None):
        i, a = divmod(int(flat), len(ai))
        if i in used_d or int(ai[a]) in out:
            continue
        used_d.add(i)
        out[int(ai[a])] = int(di[i])
    return out


def targets(pos, ball, poss, period, slots, overrides=()) -> tuple[np.ndarray, np.ndarray]:
    """Where every player heads this second, and how fast he may get there (engine/movement.py)."""
    tgt = np.empty((22, 2))
    spd = np.full(22, W["speed_mps"])
    for t in (0, 1):
        d = attack_dir(t, period)
        sl = slots[t, period]
        in_poss = poss == t
        bu = float(depth(ball[0], d))
        bv = ball[1] / PY if d > 0 else 1.0 - ball[1] / PY
        center = W["center_base"] + W["center_ball"] * bu + (W["poss_push"] if in_poss else -W["def_drop"])
        compact = W["compact_in"] if in_poss else W["compact_out"]
        u = (sl[:, 0] - 0.45) * compact + center
        v = sl[:, 1] * (1 - W["ball_shift"]) + bv * W["ball_shift"]
        u[0] = 0.02 + W["gk_ball"] * bu
        v[0] = 0.5 + (bv - 0.5) * 0.15
        if not in_poss:
            line = min(center - 0.2, bu - W["line_gap"])
            u[list(DEF)] = min(max(line, W["line_min"]), LINE_HEIGHT[t])
        else:
            cap = offside_depth(pos, t, period, ball[0]) - W["onside_margin_m"] / PX
            u[1:] = np.minimum(u[1:], cap)
        g = to_pitch(np.clip(u, 0.01, 0.99), np.clip(v, 0.02, 0.98), d)

        marking = not in_poss and bu < W["mark_zone"]
        # losing a runner only happens where defenders mark: near their own goal
        mine = [o for o in overrides if o.player // 11 == t and not in_poss and (marking or o.kind != "MARKING_LOST")]
        if marking:
            # near their own goal each outfield player marks one attacker, goal-side
            for a, m in pairs(pos, t).items():
                k = m % 11
                if any(o.player == m for o in mine):
                    continue  # his mistake or fix below decides where he goes
                mark = pos[a] - np.array([d * MARK_GAP_M, 0.0])
                g[k] += (mark - g[k]) * W["mark_pull"]
                spd[t * 11 + k] = SPRINT_MPS
        for o in mine:
            k = o.player % 11
            if o.kind == "MARKING_LOST" and o.target is not None:
                # ball-watching: drifts off his runner, a few metres toward the ball
                away = ball - pos[o.target]
                g[k] = pos[o.target] + away / max(float(np.hypot(*away)), 1e-9) * o.metres
            elif o.kind == "LATE_STEP_UP":
                g[k, 0] -= d * o.metres
            elif o.kind == "HOLD_LINE":
                others = [i for i in DEF if i != k]
                level = float(np.median(g[others, 0]))
                if d * g[k, 0] < d * level:  # level with the line, never pulled deeper
                    g[k, 0] = level
            elif o.kind == "FORCE_MARK" and o.target is not None:
                g[k] = pos[o.target] - np.array([d * MARK_GAP_M, 0.0])
                spd[o.player] = SPRINT_MPS
        tgt[t * 11 : t * 11 + 11] = g

    # pressing: the defending side's nearest outfield players close the ball down; the back four
    # only leave the line to press in their own third
    defending = 1 - poss
    own_third = depth(ball[0], attack_dir(defending, period)) < 1 / 3
    first = 1 if own_third else 1 + len(DEF)
    idx = np.arange(defending * 11 + first, defending * 11 + 11)
    planted = {o.player for o in overrides}
    dist = np.hypot(*(pos[idx] - ball).T)
    n_press = PRESSERS + (W["own_third_extra_pressers"] if own_third else 0)
    # the nearest closes the ball down, goal-side of it; the others cover behind him, fanned out
    own_goal = np.array([0.0 if attack_dir(defending, period) > 0 else PX, PY / 2])
    back = (own_goal - ball) / max(float(np.hypot(*(own_goal - ball))), 1e-9)
    side = np.array([-back[1], back[0]])
    n = 0
    for j in np.argsort(dist):
        if n == n_press or dist[j] > PRESS_RADIUS_M:
            break
        n += 1
        if idx[j] in planted:
            continue
        gap = PRESS_GAP_M if n == 1 else COVER_GAP_M
        fan = 0.0 if n == 1 else (n - 2.5) * 2 * MIN_GAP_M
        tgt[idx[j]] = ball + back * gap + side * fan
        spd[idx[j]] = W["press_speed_mps"]
    return tgt, spd


def spread(pos: np.ndarray, fixed: set[int], rounds: int = 4) -> np.ndarray:
    """Push players apart to at least MIN_GAP_M; players in `fixed` (on the ball) do not move."""
    out = pos.copy()
    for _ in range(rounds):
        moved = False
        diff = out[:, None, :] - out[None, :, :]
        dist = np.hypot(diff[..., 0], diff[..., 1])
        for i, j in zip(*np.nonzero(np.triu(dist < MIN_GAP_M, 1))):
            if i in fixed and j in fixed:
                continue  # two players contesting the ball
            d = dist[i, j]
            v = diff[i, j] / d if d > 1e-6 else np.array([1.0, 0.0])
            push = MIN_GAP_M - d
            if i in fixed:
                out[j] -= v * push
            elif j in fixed:
                out[i] += v * push
            else:
                out[i] += v * push / 2
                out[j] -= v * push / 2
            moved = True
        if not moved:
            break
    out[:, 0] = np.clip(out[:, 0], 0.3, PX - 0.3)
    out[:, 1] = np.clip(out[:, 1], 0.3, PY - 0.3)
    return out


def step(cur, tgt, spd, rng, noise=W["noise_m"]) -> np.ndarray:
    delta = tgt - cur
    dist = np.hypot(delta[:, 0], delta[:, 1])
    scale = np.minimum(1.0, spd / np.maximum(dist, 1e-9))
    move = delta * scale[:, None] + rng.normal(0.0, noise, (22, 2))
    length = np.hypot(move[:, 0], move[:, 1])
    nxt = cur + move * np.minimum(1.0, MAX_MPS / np.maximum(length, 1e-9))[:, None]
    nxt[:, 0] = np.clip(nxt[:, 0], 0.3, PX - 0.3)
    nxt[:, 1] = np.clip(nxt[:, 1], 0.3, PY - 0.3)
    return nxt


def next_pins(pins: Pins, S: int) -> list[dict[int, int]]:
    """For each second, each pinned player's next pinned second within LEAD_S."""
    ahead: list[dict[int, int]] = [{} for _ in range(S)]
    for s in sorted(pins, reverse=True):
        for i in pins[s]:
            for k in range(max(s - LEAD_S, 0), s):
                ahead[k][i] = s
    return ahead


def advance(cur, n, src, slots, pins, ahead, overrides, rng, keep=None) -> np.ndarray:
    """Positions at second n from positions at n - 1: the off-ball model, with players due on the
    ball running to their touch in time and exactly there at it."""
    tgt, spd = targets(cur, src.ball[n], src.poss[n], src.period[n], slots, overrides)
    for i, sp in ahead[n - 1].items():
        if sp > n:
            tgt[i] = pins[sp][i]
            spd[i] = min(MAX_MPS, math.hypot(*(np.array(pins[sp][i]) - cur[i])) / (sp - n + 1))
    nxt = step(cur, tgt, spd, rng)
    on_ball = set()
    for i, xy in pins.get(n, {}).items():
        if keep is None or keep[i]:
            nxt[i] = xy
            on_ball.add(i)
    return spread(nxt, on_ball)


def simulate(src: Source, events: list[Event], plants: list[Override], seed: int = 20231112) -> tuple[np.ndarray, Pins]:
    """New (S, 22, 2) positions for the whole match, and the touch pins they honour."""
    S = len(src.ball)
    slots = formation_slots(src)
    pins = touch_pins(src, events)
    ahead = next_pins(pins, S)
    rng = np.random.default_rng(seed)
    out = np.empty_like(src.pos)
    out[0] = src.pos[0]
    for n in range(1, S):
        if src.period[n] != src.period[n - 1]:
            out[n] = src.pos[n]  # half-time: both sides line up again
            continue
        ov = [o for o in plants if o.from_s <= n <= o.to_s]
        out[n] = advance(out[n - 1], n, src, slots, pins, ahead, ov, rng)
    return out, pins


# ---------------------------------------------------------------- measuring a goal


def build_up_start(src: Source, att: int, goal_s: int, longest: int = 25) -> int:
    s = goal_s
    while s > goal_s - longest and src.poss[s - 1] == att and src.period[s - 1] == src.period[goal_s]:
        s -= 1
    return s


def is_corner_kick(e: Event) -> bool:
    x, y = e.origin
    return min(x, PX - x) < 2.5 and min(y, PY - y) < 2.5


def pass_offside(pos: np.ndarray, e: Event, period: int, after: np.ndarray | None = None) -> float | None:
    """Metres the receiver is beyond the line when the pass is played, or None if onside.

    Positions are 1 Hz and the pass happens somewhere inside its second, so the receiver gets the
    benefit of the doubt, as from an official: he is judged at the deeper of his positions at the
    start (`pos`) and end (`after`) of that second.
    """
    if e.type != "pass" or e.receiver is None or e.receiver // 11 != e.team or is_corner_kick(e):
        return None
    d = attack_dir(e.team, period)
    line = offside_depth(pos, e.team, period, e.origin[0])
    u = float(depth(pos[e.receiver, 0], d))
    if after is not None:
        u = min(u, float(depth(after[e.receiver, 0], d)))
    by = (u - line) * PX
    return by if by > OFFSIDE_TOL_M else None


def attack_events(events: list[Event], att: int, start: int, goal_s: int) -> list[Event]:
    return [e for e in events if e.team == att and start <= e.s <= goal_s and e.type in ("pass", "shot")]


def safety(a, b, defenders: np.ndarray) -> float:
    """Chance a pass from a to b gets through (web/src/lab/goal.ts safety())."""
    L = math.hypot(b[0] - a[0], b[1] - a[1])
    s = 1.0
    for p in defenders:
        m = 0.0
        for u in np.linspace(0.1, 1.0, 10):
            px, py = a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u
            reach = 0.9 + 3 * max(0.0, L * u / 18 - 0.4)
            q = 1 / (1 + math.exp(-(reach - math.hypot(p[0] - px, p[1] - py)) / 0.5))
            m = max(m, q)
        s *= 1 - 0.95 * m
    return s


def shot_quality(shooter, defenders: np.ndarray) -> float:
    """How clean a finish is: 1 unpressed, lower with a defender close to the shooter."""
    near = float(np.min(np.hypot(*(defenders - shooter).T)))
    return 1.0 - 0.6 * math.exp(-near / 2.0)


@dataclass
class Suspect:
    player: int
    kind: str  # LATE_STEP_UP | MARKING_LOST
    second: int
    metres: float  # behind the line, or away from his runner
    runner: int | None  # who he kept onside / lost
    keeps_onside: bool = False
    fixed_goals: int = 0
    prevented: int = 0
    replay: dict = field(default_factory=dict)


def find_suspects(w: "World", evs: list[Event], att: int, start: int, goal_s: int, top: int = 4) -> list[Suspect]:
    """Defenders out of line (every second, as debugger/chain.py) or off their runner (at a pass or the shot)."""
    pos, src = w.final, w.src
    period = int(src.period[goal_s])
    dfd = 1 - att
    d = attack_dir(dfd, period)
    back = [dfd * 11 + k for k in DEF]
    passes = [e for e in evs if e.type == "pass" and e.receiver is not None and e.receiver // 11 == att]
    best: dict[int, Suspect] = {}
    for s in range(max(start - 2, 0), goal_s + 1):
        if src.poss[s] == dfd:
            continue
        f = pos[s]
        level = float(np.median(f[back, 0]))
        for i in back:
            gap = d * (level - f[i, 0])
            if gap <= LATE_GAP_M or i in best:
                continue  # keep the first second each mistake appears
            # does he keep someone onside? level with his line, a later pass would be offside
            keeps = None
            for e in (e for e in passes if e.s >= s):
                g = pos[e.s].copy()
                g[i, 0] = float(np.median(g[back, 0])) if d * g[i, 0] < d * float(np.median(g[back, 0])) else g[i, 0]
                nx = pos[min(e.s + 1, len(pos) - 1)]
                if pass_offside(pos[e.s], e, period, nx) is None and pass_offside(g, e, period, nx) is not None:
                    keeps = e.receiver
                    break
            best[i] = Suspect(i, "LATE_STEP_UP", s, round(float(gap), 1), keeps, keeps is not None)
    for e in evs:
        f = pos[e.s]
        target = e.receiver if e.type == "pass" else e.player
        if target is None or target // 11 != att:
            continue
        # off his runner: the marker paired with the receiver / shooter is far from him
        if float(depth(f[target, 0], attack_dir(att, period))) > 0.66:
            m = pairs(f, dfd).get(target)
            if m is not None and m % 11 != 0:
                gap = float(np.hypot(*(f[m] - f[target])))
                if gap >= LOST_MARK_M and (m not in best or best[m].kind == "MARKING_LOST" and gap > best[m].metres):
                    best[m] = Suspect(m, "MARKING_LOST", e.s, round(gap, 1), target)
    ranked = sorted(best.values(), key=lambda x: (x.keeps_onside, x.metres), reverse=True)
    return ranked[:top]


@dataclass
class World:
    """Everything a replay needs: the source, the rebuilt positions and the touch pins."""

    src: Source
    final: np.ndarray
    events: list[Event]
    pins: Pins
    ahead: list[dict[int, int]] = field(default_factory=list)
    slots: dict = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.ahead = self.ahead or next_pins(self.pins, len(self.src.ball))
        self.slots = self.slots or formation_slots(self.src)


def replay_attack(w: World, att, goal_s, start, ov_base, fix, runs, seed, keep_frames=False):
    """Re-simulate the defence from `start` with fresh noise; the attack replays its recorded
    runs and luck. Returns goals scored (and run 0's frames / stop note when asked)."""
    src, final, events = w.src, w.final, w.events
    period = int(src.period[goal_s])
    dfd = 1 - att
    di = np.arange(dfd * 11, dfd * 11 + 11)
    evs = attack_events(events, att, start, goal_s)
    by_s: dict[int, list[Event]] = {}
    for e in evs:
        by_s.setdefault(e.s, []).append(e)
    p_orig = {id(e): safety(e.origin, e.end, final[e.s][di[1:]]) for e in evs if e.type == "pass" and e.receiver is not None}
    shot = next((e for e in evs if e.type == "shot" and e.s == goal_s), None)
    q_orig = shot_quality(final[goal_s][shot.player], final[goal_s][di[1:]]) if shot else 1.0
    goals, shown = 0, None  # shown: the recorded run (frames, note, stop second, offside, run index)
    for r in range(runs):
        cur = final[start].copy()
        scored, note, stop_s, off = True, None, goal_s, None
        run_frames = [(start, cur.copy())]
        for s in range(start, goal_s + 1):
            rng = np.random.default_rng([seed, r, s])
            if s > start:
                ov = [o for o in ov_base if o.from_s <= s <= o.to_s] + ([fix] if fix and fix.from_s <= s else [])
                nxt = advance(cur, s, src, w.slots, w.pins, w.ahead, ov, rng)
                cur = final[s].copy()  # the attack keeps its recorded runs
                cur[di] = nxt[di]
                run_frames.append((s, cur.copy()))
            u = rng.random(3)
            for e in by_s.get(s, []):
                if e.type == "pass" and e.receiver is not None:
                    o = pass_offside(cur, e, period, final[min(s + 1, len(final) - 1)])
                    if o is not None:
                        scored, note, stop_s, off = False, "offside", s, (e.receiver, round(o, 1))
                        break
                    p_new = safety(e.origin, e.end, cur[di[1:]])
                    if u[0] >= p_new / max(p_orig[id(e)], 1e-9):
                        scored, note, stop_s = False, "intercepted", s
                        break
                elif e.type == "shot" and e.s == goal_s:
                    q_new = shot_quality(cur[e.player], cur[di[1:]])
                    if u[1] >= min(1.0, q_new / max(q_orig, 1e-9)):
                        scored, note, stop_s = False, "saved", s
            if not scored:
                break
        goals += scored
        # record the first run in which the fix stopped the goal (run 0 if it never did)
        if keep_frames and (shown is None or (shown[1] is None and not scored)):
            shown = (run_frames, note, stop_s, off, r)
    if shown is None:
        return goals, [], None, goal_s, None, 0
    frames, note, stop_s, off, run = shown
    return goals, frames, note, stop_s, off, run


def analyse_goal(w: World, goal: dict, plants: list[Override]) -> dict:
    """Offside check, suspects and their 200-run counts for one goal, measured on the rebuilt positions."""
    src, final, events = w.src, w.final, w.events
    att = 0 if goal["side"] == "home" else 1
    gs = goal["second"]
    period = int(src.period[gs])
    start = build_up_start(src, att, gs)
    evs = attack_events(events, att, start, gs)
    calls = [
        {"second": e.s, "passer": e.player, "receiver": e.receiver, "by_m": round(by, 1)}
        for e in evs
        if (by := pass_offside(final[e.s], e, period, final[min(e.s + 1, len(final) - 1)])) is not None
    ]
    if calls:
        return {"offside": calls[0], "offside_all": calls, "start": start}
    if goal.get("kind") == "penalty":
        return {"start": start, "suspects": []}
    sus = find_suspects(w, evs, att, start, gs)
    t0 = max(start, min((x.second for x in sus), default=gs) - 4)
    seed = 1000 + goal["n"]
    base, *_ = replay_attack(w, att, gs, t0, plants, None, TRIALS, seed)
    kept = []
    for x in sus:
        fix = (
            Override(x.player, "HOLD_LINE", x.second - 3, gs)
            if x.kind == "LATE_STEP_UP"
            else Override(x.player, "FORCE_MARK", x.second - 3, gs, target=x.runner)
        )
        ov = [o for o in plants if o.player != x.player]
        x.fixed_goals, frames, note, stop_s, off, run = replay_attack(w, att, gs, t0, ov, fix, TRIALS, seed, True)
        x.prevented = base - x.fixed_goals
        if x.prevented < MIN_PREVENTED:
            continue
        x.replay = {"frames": frames, "note": note, "stop_s": stop_s, "offside": off, "fix": fix.kind, "run": run}
        kept.append(x)
    kept.sort(key=lambda x: x.prevented, reverse=True)
    return {"start": start, "t0": t0, "baseline": base, "suspects": kept, "considered": sus}
