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
from dataclasses import dataclass, field, replace
from pathlib import Path

import numpy as np
import yaml

ROOT = Path(__file__).resolve().parents[2]
W = yaml.safe_load((ROOT / "config" / "weights.yaml").read_text(encoding="utf-8"))["movement"]

PX, PY = 105.0, 68.0
STRIDE = 49
DEF = (1, 2, 3, 4)  # RB, LB, RCB, LCB: the back four, as in engine/pitch.py
SPRINT_MPS = 7.5  # a marker tracking a runner
MAX_MPS = 9.5  # no displayed player covers more than this in one second
LEAD_S = 10  # a player due on the ball sets off for his touch this many seconds ahead
CARRY_MPS = 8.0  # a ball moving faster than this between touches is a pass, not a carry
MARK_GAP_M = 2.5  # a marker stands this far goal-side of his man
BALL_SHIFT_IN = 0.1  # how far a side in possession slides toward the ball's flank
RUNNER_MARGIN_M = 2.5  # a runner waiting for a pass stays this far onside
REBOUND_S = 3  # a save or block followed this soon by the same side is still its attack
OPEN_BALL_M = 4.0
CROSS_ZONE = 0.3  # ball this close to a team's own goal line (fraction of the pitch)...
WIDE_M = 13.0  # ...and this far from the middle is a crossing position
CROSS_LINE = 11.5 / PX  # where the back line defends a cross from: about the penalty spot  # no defender this close to the ball: the carrier can play forward, the line drops
PRESS_GAP_M = 1.5  # the first presser stops this far goal-side of the ball; the next covers further back
COVER_GAP_M = 5.0
MIN_GAP_M = 2.6  # no two players closer than this (centre to centre), except two in a recorded duel
TRACK_FROM_S = 8  # a marker's fix starts this long before the moment he was caught off his man
CONTEST_GAP_M = 1.6  # a defender may close the man on the ball down to this
SHADOW_M = 6.0  # outside the box a marker stays within this of his man, goal-side
BOX_DEPTH = 16.5 / PX  # inside the area markers go touch-tight
TRIALS = 200
OFFSIDE_TOL_M = 1.0  # 1 Hz positions with ~0.35 m noise: smaller margins are too close to call
LATE_GAP_M = 4.0  # deeper than this behind his back four's median = out of line (debugger/chain.py)
LOST_MARK_M = 3.0  # further than this from his runner at a pass or the shot = lost him
BEATEN_TO_IT_M = 0.5  # a called marker whose man is this much nearer the goal than him has lost him too
BEHIND_FINISH_M = 0.5  # on footage, a defender further than this behind the scorer cannot block the finish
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


def event_possession(events: list[Event], S: int) -> np.ndarray:
    """Which team has the ball each second, from the events: the side of the last pass or shot,
    turning over on a misplaced pass and after a shot (keeper, goal kick or kick-off). Duels are
    left out: the fixture records every one as lost."""
    poss = np.full(S, -1)
    evs = sorted((e for e in events if e.type in ("pass", "shot")), key=lambda e: e.s)
    for k, e in enumerate(evs):
        poss[e.s :] = e.team
        nxt = evs[k + 1] if k + 1 < len(evs) else None
        if e.type == "pass" and e.outcome == "incomplete":
            # a misplaced pass is still the passer's side's ball until the other side touches it: a
            # cross in the air for two seconds stays the attack's until it is headed clear
            touched = nxt is not None and nxt.team != e.team and e.s + 1 < nxt.s <= e.s + 3
            poss[nxt.s if touched and nxt is not None else e.s + 1 :] = 1 - e.team
        elif e.type == "shot":
            # a save or block that falls straight back to the attackers is the same attack
            rebound = e.outcome in ("saved", "blocked") and nxt is not None and nxt.team == e.team and nxt.s - e.s <= REBOUND_S
            if not rebound:
                poss[e.s + 1 :] = 1 - e.team
    known = np.flatnonzero(poss >= 0)
    if len(known):
        poss[: known[0]] = poss[known[0]]
    return np.where(poss < 0, 0, poss)


class Pins(dict):
    """second -> {player: where he must be}. `released[(s, i)]` is the second the pass player i
    collects at second s was played: until then he times his run on the offside line."""

    def __init__(self) -> None:
        super().__init__()
        self.released: dict[tuple[int, int], int] = {}
        # carrier pins the events don't record: a player too far to reach one runs to it instead
        self.soft: set[tuple[int, int]] = set()


def rebounds(evs: list[Event]) -> dict[Event, Event]:
    """Each saved or blocked shot whose rebound a team-mate plays next, as the pass it is for
    offside: from the shooter to the team-mate, played at the shot, at that team-mate's touch
    (the event's second ``s`` is his touch; the shot is the key)."""
    out = {}
    evs = sorted(evs, key=lambda e: e.s)
    for k, e in enumerate(evs):
        if e.type != "shot" or e.outcome not in ("saved", "blocked"):
            continue
        nxt = next((n for n in evs[k + 1 :] if n.s > e.s and n.type in ("pass", "shot", "duel")), None)
        if nxt is not None and nxt.team == e.team and nxt.player != e.player and nxt.s - e.s <= REBOUND_S:
            out[e] = replace(e, s=nxt.s, type="pass", receiver=nxt.player, end=nxt.origin)
    return out


def touch_pins(src: Source, events: list[Event]) -> Pins:
    """Where the event data puts each player on the ball.

    The fixture's tracking slots often disagree with the events (a header by H5 while H4's slot
    runs to the near post), but the events and the ball path agree. So the players on the ball
    are placed from the events: the passer, shooter or dueller at the event spot, a receiver at
    the pass's end once the ball gets there, and a player running with the ball on the ball
    until his next touch. Everyone else is left to the off-ball model.
    """
    S = len(src.ball)
    out = Pins()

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
        out.released[arrive, e.receiver] = e.s
        # he runs with the ball until the next recorded touch (his own, a team-mate's he lays it
        # off to, or the opponent who wins it); the events don't record every carry
        for s in range(arrive + 1, stop):
            if math.hypot(*(src.ball[s] - src.ball[s - 1])) > CARRY_MPS:
                break  # the ball is faster than a man can run with it: an unrecorded pass
            pin(s, e.receiver, src.ball[s])

    # A saved or blocked shot that falls to a team-mate is played to him as much as a pass is: under
    # the laws he must be onside when his team-mate shoots, so he times his run on that line too.
    for e, rb in rebounds(evs).items():
        out.released.setdefault((rb.s, rb.receiver), e.s)

    # Someone is always on a ball that is moving no faster than a man can run with it: the last
    # player of the side in possession to receive or play it, or failing that the next to touch it.
    # Without this the ball idles on its own wherever the events skip a carry or a set piece.
    by_team = {0: [e for e in evs if e.team == 0 and e.type in ("pass", "shot", "duel")],
               1: [e for e in evs if e.team == 1 and e.type in ("pass", "shot", "duel")]}
    for s in range(1, S - 1):
        t = int(src.poss[s])
        if any(i // 11 == t for i in out.get(s, {})):
            continue
        if max(math.hypot(*(src.ball[s] - src.ball[s - 1])), math.hypot(*(src.ball[s + 1] - src.ball[s]))) > CARRY_MPS:
            continue
        mine = by_team[t]
        last = next((e for e in reversed(mine) if e.s <= s), None)
        if last is not None and np.all(src.poss[last.s : s + 1] == t) and s - last.s <= 20:
            who = last.receiver if last.type == "pass" and last.receiver is not None and last.receiver // 11 == t else last.player
        else:
            nxt = next((e for e in mine if e.s > s), None)
            if nxt is None or nxt.s - s > 15 or not np.all(src.poss[s : nxt.s] == t):
                continue
            who = nxt.player
        pin(s, who, src.ball[s])
        out.soft.add((s, who))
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


@dataclass(frozen=True)
class Shape:
    """A team's shape as coaches draw it: each player's depth in metres ahead of his own back line,
    and his width (0 = left touchline, 1 = right, facing the way the team attacks). The keeper's
    entries are ignored."""

    rel: tuple[float, ...]
    v: tuple[float, ...]


@dataclass(frozen=True)
class TeamPlan:
    """How a team plays: its shape with the ball (per half, so a side can change at half-time),
    without it, how high each back line goes, and how it presses."""

    shape_in: dict[int, Shape]
    shape_out: Shape
    line_out: float  # highest back line without the ball (fraction of the pitch from own goal)
    line_in: float  # highest back line with the ball
    pressers: int = 2
    press_radius_m: float = 15.0

    def shape(self, in_poss: bool, period: int) -> Shape:
        return (self.shape_in.get(period) or self.shape_in[min(self.shape_in)]) if in_poss else self.shape_out


def default_plan() -> TeamPlan:
    """A plain 4-3-3 / 4-4-2 for a match with no plan of its own."""
    shape_in = Shape((0, 8, 8, 0, 0, 12, 30, 22, 37, 22, 30), (0.5, 0.86, 0.14, 0.62, 0.38, 0.5, 0.86, 0.62, 0.5, 0.38, 0.14))
    shape_out = Shape((0, 0, 0, 0, 0, 10, 12, 11, 25, 11, 12), (0.5, 0.82, 0.18, 0.61, 0.39, 0.56, 0.82, 0.44, 0.5, 0.44, 0.18))
    return TeamPlan({1: shape_in}, shape_out, line_out=0.38, line_in=0.5)


def offside_depth(pos: np.ndarray, att: int, period: int, ball_x: float) -> float:
    """Offside line in the attacking team's frame: second-last opponent, never behind the ball or halfway."""
    d = attack_dir(att, period)
    u = depth(pos[(1 - att) * 11 : (1 - att) * 11 + 11, 0], d)
    return max(float(np.partition(u, -2)[-2]), depth(ball_x, d), 0.5)


def assign(cost: np.ndarray) -> list[int]:
    """Minimum-cost one-to-one assignment of rows to columns (Hungarian algorithm, square matrix)."""
    n = len(cost)
    u, v, p, way = np.zeros(n + 1), np.zeros(n + 1), np.zeros(n + 1, dtype=int), np.zeros(n + 1, dtype=int)
    for i in range(1, n + 1):
        p[0], j0 = i, 0
        minv, used = np.full(n + 1, np.inf), np.zeros(n + 1, dtype=bool)
        while True:
            used[j0] = True
            i0, delta, j1 = p[j0], np.inf, 0
            for j in range(1, n + 1):
                if not used[j]:
                    cur = cost[i0 - 1, j - 1] - u[i0] - v[j]
                    if cur < minv[j]:
                        minv[j], way[j] = cur, j0
                    if minv[j] < delta:
                        delta, j1 = minv[j], j
            for j in range(n + 1):
                if used[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break
        while j0:
            j1 = way[j0]
            p[j0] = p[j1]
            j0 = j1
    rows = [0] * n
    for j in range(1, n + 1):
        rows[p[j] - 1] = j - 1
    return rows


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


def targets(pos, ball, poss, period, plans, overrides=()) -> tuple[np.ndarray, np.ndarray]:
    """Where every player heads this second, and how fast he may get there (engine/movement.py),
    with each team in its own plan's shape around a back line that moves with the ball."""
    tgt = np.empty((22, 2))
    spd = np.full(22, W["speed_mps"])
    for t in (0, 1):
        d = attack_dir(t, period)
        plan: TeamPlan = plans[t]
        in_poss = poss == t
        shape = plan.shape(in_poss, period)
        bu = float(depth(ball[0], d))
        bv = ball[1] / PY if d > 0 else 1.0 - ball[1] / PY
        if in_poss:
            # the back line climbs as the ball goes forward, up to the plan's height
            anchor = min(plan.line_in, max(W["line_min"], 0.12 + 0.5 * bu))
        else:
            # without the ball it steps up with the ball to the plan's height, always goal-side of it
            anchor = min(plan.line_out, max(W["line_min"], min(0.14 + 0.5 * bu, bu - W["line_gap"])))
            # a cross coming in from wide near the box: the line drops to protect it (penalty-spot depth)
            if bu < CROSS_ZONE and abs(ball[1] - PY / 2) > WIDE_M:
                anchor = min(anchor, CROSS_LINE)
            # "closed ball, step up; open ball, drop": when nobody is pressing the man on the ball
            # he can play in behind, so the line drops to the deepest runner instead of holding
            mine_out = pos[t * 11 + 1 : t * 11 + 11]
            if float(np.min(np.hypot(*(mine_out - ball).T))) > OPEN_BALL_M:
                runners = pos[(1 - t) * 11 + 1 : (1 - t) * 11 + 11]
                deepest = float(np.min(depth(runners[:, 0], d)))
                anchor = max(W["line_min"], min(anchor, deepest - 1.0 / PX))
        u = anchor + np.array(shape.rel) / PX
        # a side with the ball keeps its width; without it, the block slides across to the ball
        shift = BALL_SHIFT_IN if in_poss else W["ball_shift"]
        v = np.array(shape.v) * (1 - shift) + bv * shift
        u[0] = 0.02 + W["gk_ball"] * bu
        v[0] = 0.5 + (bv - 0.5) * 0.15
        if in_poss:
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
                g[k] = goal_side(pos[o.player], pos[o.target], d)
                spd[o.player] = SPRINT_MPS
        tgt[t * 11 : t * 11 + 11] = g

    # recovery runs: a defender caught upfield of the ball, or of the attacker he must track, sprints back
    defending = 1 - poss
    dd = attack_dir(defending, period)
    attackers = pos[(1 - defending) * 11 + 1 : (1 - defending) * 11 + 11]
    deepest_attacker = float(np.min(depth(attackers[:, 0], dd)))
    for i in range(defending * 11 + 1, defending * 11 + 11):
        me = float(depth(pos[i, 0], dd))
        if me > float(depth(ball[0], dd)) + 0.02 or me > deepest_attacker + 0.02:
            spd[i] = max(spd[i], SPRINT_MPS)

    # pressing: the defending side's nearest outfield players close the ball down; the back four
    # only leave the line to press in their own third
    own_third = depth(ball[0], attack_dir(defending, period)) < 1 / 3
    first = 1 if own_third else 1 + len(DEF)
    idx = np.arange(defending * 11 + first, defending * 11 + 11)
    planted = {o.player for o in overrides}
    dist = np.hypot(*(pos[idx] - ball).T)
    press: TeamPlan = plans[defending]
    n_press = press.pressers + (W["own_third_extra_pressers"] if own_third else 0)
    # the nearest closes the ball down, goal-side of it; the others cover behind him, fanned out
    own_goal = np.array([0.0 if attack_dir(defending, period) > 0 else PX, PY / 2])
    back = (own_goal - ball) / max(float(np.hypot(*(own_goal - ball))), 1e-9)
    side = np.array([-back[1], back[0]])
    n = 0
    for j in np.argsort(dist):
        if n == n_press or dist[j] > press.press_radius_m:
            break
        n += 1
        if idx[j] in planted:
            continue
        gap = PRESS_GAP_M if n == 1 else COVER_GAP_M
        fan = 0.0 if n == 1 else (n - 2.5) * 2 * MIN_GAP_M
        tgt[idx[j]] = ball + back * gap + side * fan
        spd[idx[j]] = W["press_speed_mps"]
    return tgt, spd


def goal_side(me: np.ndarray, man: np.ndarray, d: float) -> np.ndarray:
    """Where a marker goes to track his man: always between him and the goal. Far from goal he
    holds his depth (never chasing upfield past his man), staying within a few metres as the man
    comes on; in the box he is touch-tight."""
    um, ua = float(depth(me[0], d)), float(depth(man[0], d))
    if ua < BOX_DEPTH:
        u = ua - CONTEST_GAP_M / PX
    else:
        u = max(min(um, ua - CONTEST_GAP_M / PX), ua - SHADOW_M / PX)
    x = u * PX if d > 0 else PX - u * PX
    return np.array([x, man[1]])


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
            # an opponent may close the man on the ball down to a body's width; team-mates keep apart
            gap = CONTEST_GAP_M if (i in fixed or j in fixed) and i // 11 != j // 11 else MIN_GAP_M
            d = dist[i, j]
            if d >= gap:
                continue
            v = diff[i, j] / d if d > 1e-6 else np.array([1.0, 0.0])
            push = gap - d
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


def advance(cur, n, src, plans, pins, ahead, overrides, rng, keep=None, known=None) -> np.ndarray:
    """Positions at second n from positions at n - 1: the off-ball model, with players due on the
    ball running to their touch in time and exactly there at it."""
    tgt, spd = targets(cur, src.ball[n], src.poss[n], src.period[n], plans, overrides)
    for i, sp in ahead[n - 1].items():
        if sp <= n:
            continue
        tgt[i] = pins[sp][i]
        spd[i] = min(MAX_MPS, math.hypot(*(np.array(pins[sp][i]) - cur[i])) / (sp - n + 1))
        played = pins.released.get((sp, i)) if isinstance(pins, Pins) else None
        if played is not None and n <= played:
            # a runner waits on the offside line until the pass is played, then goes
            t = i // 11
            d = attack_dir(t, int(src.period[n]))
            # a stride or two of margin: the line may still be dropping while he waits
            cap = offside_depth(cur, t, int(src.period[n]), src.ball[n][0]) - RUNNER_MARGIN_M / PX
            if float(depth(tgt[i][0], d)) > cap:
                tgt[i][0] = cap * PX if d > 0 else PX - cap * PX
                spd[i] = SPRINT_MPS
    nxt = step(cur, tgt, spd, rng)
    on_ball = set()
    soft = pins.soft if isinstance(pins, Pins) else set()
    for i, xy in pins.get(n, {}).items():
        if keep is None or keep[i]:
            gap = float(np.hypot(xy[0] - cur[i][0], xy[1] - cur[i][1]))
            if (n, i) in soft and gap > MAX_MPS:
                nxt[i] = cur[i] + (np.array(xy) - cur[i]) * (MAX_MPS / gap)
                continue
            nxt[i] = xy
            on_ball.add(i)
    if known is not None:
        # replaying a recorded attack: the side on the ball is where it really was
        att = slice(int(src.poss[n]) * 11, int(src.poss[n]) * 11 + 11)
        nxt[att] = known[att]
    # a tight marker runs with his man within the second, not a second behind him
    for o in overrides:
        if o.kind == "FORCE_MARK" and o.target is not None and int(src.poss[n]) != o.player // 11:
            d = attack_dir(o.player // 11, int(src.period[n]))
            move = goal_side(cur[o.player], nxt[o.target], d) - cur[o.player]
            length = float(np.hypot(*move))
            nxt[o.player] = cur[o.player] + move * min(1.0, SPRINT_MPS / max(length, 1e-9))
    return spread(nxt, on_ball)


@dataclass(frozen=True)
class Penalty:
    """A penalty kick: for `lead` seconds before it, the laws' set-up holds."""

    s: int
    taker: int
    spot: tuple[float, float]
    lead: int = 8


def penalty_setup(pos: np.ndarray, pk: Penalty, period: int) -> np.ndarray:
    """Everyone but the taker and the defending keeper outside the area and the arc (9.15 m from
    the spot); the keeper on his line; the taker just behind the ball."""
    out = pos.copy()
    gx = 0.0 if pk.spot[0] < PX / 2 else PX  # the goal line the kick is taken at
    inward = 1.0 if gx == 0.0 else -1.0
    keeper = (1 - pk.taker // 11) * 11
    spot = np.array(pk.spot)
    for i in range(22):
        if i == pk.taker:
            out[i] = spot - np.array([inward * 1.5, 0.0])
        elif i == keeper:
            out[i] = (gx + inward * 0.4, PY / 2)
        else:
            p = out[i]
            in_area = inward * (p[0] - gx) < 16.5 + 0.8 and abs(p[1] - PY / 2) < 20.16 + 0.8
            if in_area:
                p = np.array([gx + inward * (16.5 + 1.5), p[1]])
            gap = p - spot
            dist = float(np.hypot(*gap))
            if dist < 9.15 + 0.8:
                p = spot + (gap / max(dist, 1e-9) if dist > 1e-6 else np.array([inward, 0.0])) * (9.15 + 0.8)
                if inward * (p[0] - gx) < 16.5 + 1.0:  # the arc is outside the area only
                    p[0] = gx + inward * (16.5 + 1.5)
            out[i] = p
    return spread(out, {pk.taker, keeper})


def simulate(
    src: Source,
    events: list[Event],
    plants: list[Override],
    seed: int = 20231112,
    penalties: tuple[Penalty, ...] = (),
    plans: tuple[TeamPlan, TeamPlan] | None = None,
) -> tuple[np.ndarray, Pins]:
    """New (S, 22, 2) positions for the whole match, and the touch pins they honour."""
    S = len(src.ball)
    plans = plans or (default_plan(), default_plan())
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
        out[n] = advance(out[n - 1], n, src, plans, pins, ahead, ov, rng)
        for pk in penalties:
            if pk.s - pk.lead <= n <= pk.s:
                # walk into the set-up, then hold it until the kick
                t = min(1.0, (n - (pk.s - pk.lead)) / 3)
                out[n] = out[n] + (penalty_setup(out[n], pk, int(src.period[n])) - out[n]) * t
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
    """How likely a finish is to beat the nearest defender: a man touch-tight to the scorer blocks
    or wins it most of the time, one 4 m away hardly ever."""
    near = float(np.min(np.hypot(*(defenders - shooter).T)))
    return 1.0 - 0.85 * math.exp(-near / 1.5)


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
    seen: int | None = None  # a lost runner: when the ball reached his man (``second`` is when he let him go)
    replay: dict = field(default_factory=dict)


def responsible(w: "World", s: int, defending: int) -> dict[int, int]:
    """Who should be marking whom at second s, by the team's plan: the defenders' zones (the spots
    their shape puts them in) matched one-to-one to the attackers so the whole team covers the most
    with the least distance, not whoever happens to be closest."""
    f = w.final[s]
    spots, _ = targets(f, w.src.ball[s], 1 - defending, int(w.src.period[s]), w.plans)
    di = np.arange(defending * 11 + 1, defending * 11 + 11)
    ai = np.arange((1 - defending) * 11 + 1, (1 - defending) * 11 + 11)
    cost = np.hypot(*(spots[di][:, None, :] - f[ai][None, :, :]).transpose(2, 0, 1))
    return {int(ai[a]): int(di[k]) for k, a in enumerate(assign(cost))}


def find_suspects(w: "World", evs: list[Event], att: int, start: int, goal_s: int, top: int = 4, marks: dict[int, int] | None = None) -> list[Suspect]:
    """Defenders out of line (every second, as debugger/chain.py) or off their runner (at a pass or the shot).
    `marks` (attacker -> defender) is a marking job the footage shows, which wins over the zones."""
    pos, src = w.final, w.src
    period = int(src.period[goal_s])
    dfd = 1 - att
    d = attack_dir(dfd, period)
    back = [dfd * 11 + k for k in DEF]
    passes = [e for e in evs if e.type == "pass" and e.receiver is not None and e.receiver // 11 == att]
    best: dict[int, Suspect] = {}  # late step-ups, by defender
    lost: dict[int, Suspect] = {}  # lost runners, by the runner: only his marker at the latest touch
    # A goal straight from a corner has no line to hold: nobody is offside from a corner, and the
    # defenders on the posts and the six-yard line are meant to be deep. Only marking counts there.
    att_evs = [e for e in evs if e.team == att and start <= e.s <= goal_s and e.type in ("pass", "shot")]
    direct_corner = len(att_evs) >= 2 and is_corner_kick(att_evs[-2]) and att_evs[-1].type == "shot"
    for s in range(max(start - 2, 0), goal_s + 1):
        if direct_corner:
            break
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
        # off his runner: the marker paired with the receiver / shooter is far from him, or (a
        # marking job the footage settles) on the wrong side of him: his man nearer the goal
        ad = attack_dir(att, period)
        if float(depth(f[target, 0], ad)) > 0.66:
            m = (marks or {}).get(target, responsible(w, e.s, dfd).get(target))
            if m is not None and m % 11 != 0:
                called = target in (marks or {})

                def off(row) -> bool:
                    far = float(np.hypot(*(row[m] - row[target]))) >= LOST_MARK_M
                    ahead = called and (float(depth(row[target][0], ad)) - float(depth(row[m][0], ad))) * PX > BEATEN_TO_IT_M
                    return far or ahead

                gap = float(np.hypot(*(f[m] - f[target])))
                # the man responsible is the one assigned to him when the ball reaches him last
                if off(f) and (target not in lost or e.s >= (lost[target].seen or 0)):
                    # the mistake starts when he let his man go in the final third, not when the ball arrived
                    onset = e.s
                    while (
                        onset - 1 >= max(start, e.s - 15)
                        and float(depth(pos[onset - 1][target][0], ad)) > 0.66
                        and off(pos[onset - 1])
                    ):
                        onset -= 1
                    if direct_corner:
                        # at a corner a marker's job starts with the kick, when his man makes his run
                        onset = max(onset, att_evs[-2].s)
                    lost[target] = Suspect(m, "MARKING_LOST", onset, round(gap, 1), target, seen=e.s)
    ranked = sorted([*best.values(), *lost.values()], key=lambda x: (x.keeps_onside, x.metres), reverse=True)
    return ranked[:top]


@dataclass
class World:
    """Everything a replay needs: the source, the rebuilt positions and the touch pins."""

    src: Source
    final: np.ndarray
    events: list[Event]
    pins: Pins
    ahead: list[dict[int, int]] = field(default_factory=list)
    plans: tuple = ()

    def __post_init__(self) -> None:
        self.ahead = self.ahead or next_pins(self.pins, len(self.src.ball))
        self.plans = self.plans or (default_plan(), default_plan())


def replay_attack(w: World, att, goal_s, start, ov_base, fix, runs, seed, keep_frames=False, filmed=False, busy=frozenset()):
    """Re-simulate the defence from `start` with fresh noise; the attack replays its recorded
    runs and luck. Returns goals scored (and run 0's frames / stop note when asked).
    `filmed`: the defence was measured from the footage, so it keeps its filmed paths and only the
    fixed defender is re-simulated (as played, the goal goes in every time).
    `busy`: defenders the footage has marking someone else; they do not contest the finish."""
    src, final, events = w.src, w.final, w.events
    period = int(src.period[goal_s])
    dfd = 1 - att
    di = np.arange(dfd * 11, dfd * 11 + 11)
    evs = attack_events(events, att, start, goal_s)
    by_s: dict[int, list[Event]] = {}
    for e in evs:
        by_s.setdefault(e.s, []).append(e)
    rb = rebounds(evs)
    p_orig = {id(e): safety(e.origin, e.end, final[e.s][di[1:]]) for e in evs if e.type == "pass" and e.receiver is not None}
    shot = next((e for e in evs if e.type == "shot" and e.s == goal_s), None)
    free = np.array([i for i in di[1:] if i not in busy])
    ad = attack_dir(att, period)

    def contest(rows: np.ndarray, shooter: int) -> np.ndarray:
        """Who can block the finish: on footage, a defender a step behind the scorer cannot reach
        it (his man got ahead of him), so only those level with him or goal-side count."""
        d = rows[free]
        if not filmed:
            return d
        ahead = (depth(d[:, 0], ad) - float(depth(rows[shooter][0], ad))) * PX > -BEHIND_FINISH_M
        return d[ahead] if ahead.any() else (rows[shooter] + 50.0)[None]  # nobody can: a stand-in far away

    q_orig = shot_quality(final[goal_s][shot.player], contest(final[goal_s], shot.player)) if shot else 1.0
    goals, shown = 0, None  # shown: the recorded run (frames, note, stop second, offside, run index)
    for r in range(runs):
        cur = final[start].copy()
        scored, note, stop_s, off = True, None, goal_s, None
        run_frames = [(start, cur.copy())]
        for s in range(start, goal_s + 1):
            rng = np.random.default_rng([seed, r, s])
            if s > start:
                ov = [o for o in ov_base if o.from_s <= s <= o.to_s] + ([fix] if fix and fix.from_s <= s else [])
                nxt = advance(cur, s, src, w.plans, w.pins, w.ahead, ov, rng, known=final[s])
                cur = final[s].copy()  # the attack keeps its recorded runs
                if filmed:
                    if fix is not None:
                        cur[fix.player] = nxt[fix.player]
                else:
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
                elif e in rb and (o := pass_offside(cur, replace(rb[e], s=e.s), period, final[min(s + 1, len(final) - 1)])) is not None:
                    scored, note, stop_s, off = False, "offside", s, (rb[e].receiver, round(o, 1))
                    break
                elif e.type == "shot" and e.s == goal_s:
                    q_new = shot_quality(cur[e.player], contest(cur, e.player))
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
    # a rebound off the keeper is judged at the shot, like the pass it is
    played = sorted([*evs, *(replace(r, s=e.s) for e, r in rebounds(evs).items())], key=lambda e: e.s)
    calls = [
        {"second": e.s, "passer": e.player, "receiver": e.receiver, "by_m": round(by, 1)}
        for e in played
        if (by := pass_offside(final[e.s], e, period, final[min(e.s + 1, len(final) - 1)])) is not None
    ]
    if calls:
        return {"offside": calls[0], "offside_all": calls, "start": start}
    if goal.get("kind") == "penalty":
        return {"start": start, "suspects": []}
    slot = lambda p: (0 if p[0] == "H" else 11) + int(p[1:]) - 1
    marks = {slot(a): slot(d) for a, d in goal.get("marks", {}).items()}
    sus = find_suspects(w, evs, att, start, gs, marks=marks)
    considered = list(sus)
    if goal.get("analyst_only"):
        # the analyst has watched it and named the mistakes himself (the spec's duels): the model's
        # own suspects are kept as considered but none is charged
        sus = []
    t0 = max(start, min(((x.seen or x.second) - (TRACK_FROM_S if x.kind == "MARKING_LOST" else 3) for x in sus), default=gs) - 1)
    seed = 1000 + goal["n"]
    filmed = bool(goal.get("play", {}).get("players"))
    # a defender the footage has on another man is busy with him, not contesting this finish
    shooter = next((e.player for e in evs if e.type == "shot" and e.s == gs), None)
    busy = frozenset(d for a, d in marks.items() if a != shooter)
    base, *_ = replay_attack(w, att, gs, t0, plants, None, TRIALS, seed, filmed=filmed, busy=busy)
    kept = []
    for x in sus:
        fix = (
            Override(x.player, "HOLD_LINE", x.second - 3, gs)
            if x.kind == "LATE_STEP_UP"
            # a lost runner is lost long before the shot: the fix tracks him from the start of the attack
            else Override(x.player, "FORCE_MARK", max(start, (x.seen or x.second) - TRACK_FROM_S), gs, target=x.runner)
        )
        ov = [o for o in plants if o.player != x.player]
        x.fixed_goals, frames, note, stop_s, off, run = replay_attack(w, att, gs, t0, ov, fix, TRIALS, seed, True, filmed=filmed, busy=busy)
        x.prevented = base - x.fixed_goals
        if x.prevented < MIN_PREVENTED:
            continue
        x.replay = {"frames": frames, "note": note, "stop_s": stop_s, "offside": off, "fix": fix.kind, "run": run}
        kept.append(x)
    # duels the footage shows lost (a ball missed, a man beaten one-on-one): fixed, he wins it, and
    # the move dies in `p` of the replays (the analyst's estimate, in the goal's spec, as the
    # penalty's TACKLE_WIN_P is the model's); otherwise the attack goes on as it happened and scores
    for dl in goal.get("duels", []):
        by, on, ds, p = slot(dl["by"]), slot(dl["on"]), int(dl["second"]), float(dl["p"])
        x = Suspect(by, "DUEL_LOST", ds, round(p, 2), on)
        x.prevented = int(round(base * p))
        x.fixed_goals = base - x.prevented
        dd = attack_dir(1 - att, period)
        rows = []
        shot = next((e for e in evs if e.type == "shot" and e.s == gs), None)
        for s in range(max(0, ds - 6), ds + 1):
            row = final[s].copy()
            if s >= ds - 1:
                man = final[s][on]
                if s == gs and shot is not None and shot.player == on:
                    # at the goal second the site draws the scorer where the shot was struck: the
                    # fixed defender wins it there, not where the tracking had him a moment before
                    man = np.array(shot.origin)
                    row[on] = man
                row[by] = goal_side(final[s][by], man, dd)  # on him, between him and the goal
            rows.append((s, row))
        x.replay = {"frames": rows, "note": "won", "stop_s": ds, "offside": None, "fix": "WIN_DUEL", "run": 0}
        kept.append(x)
    kept.sort(key=lambda x: x.prevented, reverse=True)
    # one entry per defender: his mistake whose fix matters most
    seen: set[int] = set()
    kept = [x for x in kept if not (x.player in seen or seen.add(x.player))]
    return {"start": start, "t0": t0, "baseline": base, "suspects": kept, "considered": considered}


# A one-on-one challenge on the edge of the box is won about half the time (a model assumption,
# not measured): the collision fix gives the ball back to the defence in that share of replays.
TACKLE_WIN_P = 0.5
COVER_M = 5.0  # the covering defender sits this far goal-side of the attacker


def analyse_penalty(w: World, goal: dict, xg_pen: float, xg_before: float) -> dict:
    """A penalty's mistakes, as read from the footage, each fixed and replayed TRIALS times.

    As played, every replay reaches the penalty, which scores at its xG. Two fixes:
      COLLISION   the defender who doubled up holds his zone instead; his team-mate takes the
                  attacker on alone and wins the ball in TACKLE_WIN_P of replays (the move dies
                  there), otherwise the attack goes on as recorded and still ends in the penalty.
      FOUL_IN_BOX no hold: the cross is contested and is the chance it was before the foul.
    The same random draws serve every fix (common random numbers), as in replay_attack.
    """
    src, final = w.src, w.final
    att = 0 if goal["side"] == "home" else 1
    foul = goal["foul"]
    fs = int(foul["second"])
    start = build_up_start(src, att, fs)
    seed = 1000 + goal["n"]
    u = np.random.default_rng(seed).random((TRIALS, 3))
    pen = u[:, 0] < xg_pen
    base = int(pen.sum())
    period = int(src.period[fs])
    out = []

    def frames_until(stop: int, move=None, lead: int = 6) -> list[tuple[int, np.ndarray]]:
        # each fixed replay opens a few seconds before its own mistake, not at the start of the move
        rows = []
        for s in range(max(t0, stop - lead), stop + 1):
            pos = final[s].copy()
            if move is not None:
                move(s, pos)
            rows.append((s, pos))
        return rows

    col = goal.get("collision")
    t0 = max(start, (int(col["second"]) if col else fs) - 10)
    if col:
        cs, by, mate, on = int(col["second"]), int(col["by"]), int(col["with"]), int(col["on"])
        # the second man covers instead of challenging too: goal-side of the attacker, a few metres
        # behind his team-mate's challenge, between the ball and the goal
        goal = np.array([PX if attack_dir(att, period) > 0 else 0.0, PY / 2])

        def cover(s):
            man = final[s][on]
            v = goal - man
            return man + v / max(float(np.hypot(*v)), 1e-9) * COVER_M

        hold = {s: cover(s) for s in range(cs - 4, cs + 1)}

        def held(s, pos):
            if s >= cs - 3:
                pos[by] = hold[min(s, cs)]

        scored = pen & (u[:, 1] >= TACKLE_WIN_P)
        x = Suspect(by, "COLLISION", cs, round(float(np.hypot(*(final[cs][by] - final[cs][mate]))), 1), on)
        x.fixed_goals = int(scored.sum())
        x.prevented = base - x.fixed_goals
        run = int(np.argmax(~scored)) if (~scored).any() else 0
        x.replay = {"frames": frames_until(cs, held), "note": "won", "stop_s": cs, "offside": None,
                    "fix": "HOLD_ZONE", "run": run, "partner": mate}
        out.append(x)
    by, on = int(foul["by"]), int(foul["on"])
    d = attack_dir(1 - att, period)  # the defender's direction, as goal_side takes it

    def hands_off(s, pos):
        if s >= fs - 1:
            # goal-side of him, an arm's length away, not on his shirt
            pos[by] = goal_side(final[s][by], final[s][on], d)

    scored = u[:, 2] < xg_before
    x = Suspect(by, "FOUL_IN_BOX", fs, round(xg_before, 2), on)
    x.fixed_goals = int(scored.sum())
    x.prevented = base - x.fixed_goals
    run = int(np.argmax(~scored)) if (~scored).any() else 0
    x.replay = {"frames": frames_until(fs, hands_off, 4), "note": "missed", "stop_s": fs, "offside": None,
                "fix": "NO_HOLD", "run": run}
    out.append(x)
    out.sort(key=lambda x: x.prevented, reverse=True)
    return {"start": start, "t0": t0, "baseline": base, "suspects": out, "considered": out}
