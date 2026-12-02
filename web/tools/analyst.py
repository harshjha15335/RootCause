"""
The clip analyst: mistakes found from tools/auto.py's tracks alone, no hand input, then drawn as a film.

    python tools/analyst.py <auto_out/name/positions.json> [--shot 37.6] [--defending 0|1] [--film]

What it reads from the tracks (no events, no ball: an uploaded clip has neither):
  the end      the goal being attacked: the one the play is nearest at the shot (and the keeper stands in)
  the sides    the defending team is the one with more of the players nearest that goal line
  the shot     the last placed sample, unless --shot says when the ball was hit
  the marking  at every sample, each attacker near goal is paired with one defender (Hungarian on how far
               the defender is from the spot goal-side of him), so a pairing can be followed back in time
  danger       each attacker's chance at the shot: a simple shot model (distance and angle to goal) times
               how free he is (the nearest defender's distance, against what a block or a challenge needs)

What it calls, each with the numbers behind it:
  the ball     the detector's ball candidates linked into one path (painted spots and anything stuck to
               the screen dropped); the side on the ball most is attacking, and the shot is the last
               attacker at the ball before it reaches the goal mouth. A ball in the air can't be placed
               from one camera, so for a header or a volley --shot (the uploader's tap) says when
  LOST_RUNNER  the shooter's marker (who was paired with him over the last two seconds) was more than
               LOST_MARK_M off him, or the shooter got BEATEN_M goal-side of him; the same for the most
               dangerous other attacker, at a quarter of the weight. The fix: the marker goal-side of him
  DUEL_LOST    as LOST_RUNNER, but the marker was within DUEL_M of the shooter: he was there, he lost it
  OUT_OF_LINE  a defender deeper than his back line by more than LATE_GAP_M, keeping an attacker onside
               who would have been offside with the line held
A clip with several camera angles (the live picture, then replays) is read one angle at a time: every
angle that shows the shot is analysed on its own, and the calls are matched across angles by where the
two players stand on the pitch at the shot (the tracker's numbers differ per angle). A call seen from
more than one angle says so, and its share is the average over the angles that saw the shot.
Each call's share is an estimate: how much of the chance the fix removes (the danger with the defender
moved, re-scored), not a replay. Writes analysis.json beside the positions, and with --film a film
(the same drawings as the analyst films) in auto_out/<name>/film/.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import linear_sum_assignment

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

PX, PY = 105.0, 68.0
GOAL_HALF = 3.66
DANGER_ZONE_M = 32.0  # attackers further than this from goal are not marked tight
MARK_GAP_M = 1.5  # inside the box a marker stands this far goal-side of his man (defence_model: 2.5 outside)
LOST_MARK_M = 3.0  # further than this from his runner at the shot = lost him (as defence_model.py)
LATE_GAP_M = 4.0  # deeper than this behind his back line's median = out of line (as defence_model.py)
DUEL_M = 2.5  # a defender this close to the shooter was there: he lost the duel, not his man...
DUEL_AHEAD_M = 1.5  # ...unless the shooter is this much nearer goal than him: then he was beaten to it
OFF_BALL_WEIGHT = 0.25  # a free man who didn't get the ball counts this much of his chance toward the goal
CLOSE_M = 1.2  # a defender this close can block or challenge: the attacker is not free
OPEN_M = 5.0  # this far away he is no help at all
OFFSIDE_TOL_M = 1.0
BEHIND_M = 0.5  # a defender further than this behind the shooter can't block (defence_model BEHIND_FINISH_M)
BEATEN_M = 0.5  # a runner this much nearer goal than his marker has got goal-side of him (BEATEN_TO_IT_M)
MOUTH_M = 3.0  # the ball within this of the goal line, between the posts (with a margin): it reached goal
SHOT_TOUCH_M = 2.5  # the finish: a looser touch radius, the ball moves fast at a shot
ARRIVE_NEAR_M = 6.0  # an attacker this near the ball as it reaches goal may have touched it between samples
MIN_ANGLE_SAMPLES = 8  # an angle shorter than this (2 s at 0.25 s) is too short to read
MERGE_M = 4.0  # two angles' calls on players this close (at the shot, on the pitch) are one call
# how an angle's shot was found. Only an attacker seen at the ball as it heads into goal, or the moment
# and scorer the uploader gave, are facts; anything else (the ball "arriving" with nobody seen on it, the
# nearest man to it as it lands) is a guess, and a guess blames nobody.
FOUND_SHOT = ("touch", "marked")
APPROACH_M = 2.0  # the ball must come this much nearer goal in the samples before it "arrives" (no false sightings)
SCORER_PX = 120  # the uploader's click on the scorer: the nearest player's feet within this many pixels


# --- reading the tracks ---------------------------------------------------------------------------------

class Tracks:
    def __init__(self, data: dict, seg: int | None = None):
        self.data = data
        self.seg = seg
        self.frames = [f for f in data["frames"] if f.get("placed") and (seg is None or f.get("seg") == seg)]
        self.times = np.array([f["t"] for f in self.frames])
        self.info = {t["id"]: t for t in data["tracks"]}

    def at(self, t: float) -> dict:
        """The placed sample nearest t."""
        return self.frames[int(np.argmin(np.abs(self.times - t)))]

    def players(self, fr: dict, team: int | None = None, role: str = "player") -> dict[int, np.ndarray]:
        return {p["id"]: np.array([p["x"], p["y"]]) for p in fr["players"]
                if p["role"] == role and (team is None or p["team"] == team)}

    def keeper(self, fr: dict, goal_x: float) -> np.ndarray | None:
        ks = [np.array([p["x"], p["y"]]) for p in fr["players"] if p["role"] == "keeper"]
        ks = [k for k in ks if abs(k[0] - goal_x) < 20]
        return min(ks, key=lambda k: abs(k[0] - goal_x)) if ks else None


SPOTS = [(11.0, 34.0), (94.0, 34.0), (52.5, 34.0)]  # painted spots the detector takes for a ball
SKIP_COST = 2.5  # the ball's path may skip a sample (not seen, or in the air above the crowd) at this cost
BALL_MAX_MPS = 45.0  # faster than any shot: two candidates further apart than this are not one ball
TOUCH_M = 1.8  # the ball this close to a player's feet: his touch


def screen_fixed(tr: Tracks) -> set[tuple[int, int]]:
    """Candidate spots stuck to the screen, not the pitch: the same pixel in many samples while the
    camera moves under it (a logo, a taskbar icon, a scoreboard dot)."""
    seen: dict[tuple[int, int], list] = {}
    for fr in tr.frames:
        H = np.array(fr["H"])
        for x, y, _ in fr.get("ball_candidates", []):
            key = (int(round(x / 6)), int(round(y / 6)))
            q = cv2.perspectiveTransform(np.float32([[[x, y]]]), H)[0][0]
            seen.setdefault(key, []).append(q)
    fixed = set()
    for key, qs in seen.items():
        if len(qs) >= max(4, 0.2 * len(tr.frames)):
            spread = float(np.max(np.linalg.norm(np.array(qs) - np.median(qs, axis=0), axis=1)))
            if spread > 3.0:  # on the pitch it would have stayed put; it moved with the camera
                fixed.add(key)
    return fixed


def ball_path(tr: Tracks) -> dict[float, np.ndarray]:
    """The ball's path through the samples: one candidate (or none) per sample, chosen by dynamic
    programming over the detector's candidates, each scored by its confidence and linked to the last
    by a speed a ball can have. A candidate on a painted spot or off the pitch is not the ball."""
    cands = []  # per frame: [(pitch xy, cost)]
    stuck = screen_fixed(tr)
    for fr in tr.frames:
        H = np.array(fr["H"])
        here = []
        for x, y, c in fr.get("ball_candidates", []):
            if (int(round(x / 6)), int(round(y / 6))) in stuck:
                continue
            q = cv2.perspectiveTransform(np.float32([[[x, y]]]), H)[0][0]
            if not (-2 < q[0] < PX + 2 and -2 < q[1] < PY + 2):
                continue
            if any(np.hypot(q[0] - sx, q[1] - sy) < 1.0 for sx, sy in SPOTS):
                continue
            here.append((np.array(q, float), -math.log(max(c, 1e-3))))
        cands.append(here)
    n = len(cands)
    best: dict[tuple, tuple] = {}  # (frame, cand) -> (cost so far, previous key)
    for i in range(n):
        for j, (q, cost) in enumerate(cands[i]):
            options = [(SKIP_COST * i + cost, None)]
            for i0 in range(max(0, i - 5), i):
                for j0, (q0, _) in enumerate(cands[i0]):
                    if (i0, j0) not in best:
                        continue
                    dt = tr.times[i] - tr.times[i0]
                    dist = float(np.hypot(*(q - q0)))
                    if dt <= 0 or dist / dt > BALL_MAX_MPS:
                        continue
                    options.append((best[(i0, j0)][0] + cost + 0.03 * dist + SKIP_COST * (i - i0 - 1), (i0, j0)))
            best[(i, j)] = min(options, key=lambda o: o[0])
    if not best:
        return {}
    end = min(best, key=lambda k: best[k][0] + SKIP_COST * (n - 1 - k[0]))
    path, k = {}, end
    while k is not None:
        path[float(tr.times[k[0]])] = cands[k[0]][k[1]][0]
        k = best[k][1]
    return path


def touches(tr: Tracks, ball: dict[float, np.ndarray]) -> list[tuple[float, int, int]]:
    """(time, player id, team) for every sample where the ball is at an outfield player's feet."""
    out = []
    for t, q in sorted(ball.items()):
        fr = tr.at(t)
        ps = [(float(np.hypot(p["x"] - q[0], p["y"] - q[1])), p) for p in fr["players"] if p["role"] == "player" and p["team"] in (0, 1)]
        if ps:
            d, p = min(ps, key=lambda dp: dp[0])
            if d <= TOUCH_M:
                out.append((t, p["id"], p["team"]))
    return out


def goal_end(tr: Tracks, shot_t: float) -> float:
    fr = tr.at(shot_t)
    k = [p for p in fr["players"] if p["role"] == "keeper"]
    if k:
        return 0.0 if k[0]["x"] < PX / 2 else PX
    xs = [p["x"] for p in fr["players"] if p["role"] == "player"]
    return 0.0 if np.mean(xs) < PX / 2 else PX


def defending_team(tr: Tracks, shot_t: float, goal_x: float) -> int:
    """The side with more of the six outfield players nearest the goal line, over the last two seconds."""
    votes = [0, 0]
    for fr in tr.frames:
        if shot_t - 2.0 <= fr["t"] <= shot_t:
            ps = [p for p in fr["players"] if p["role"] == "player" and p["team"] in (0, 1)]
            ps.sort(key=lambda p: abs(p["x"] - goal_x))
            for p in ps[:6]:
                votes[p["team"]] += 1
    return int(np.argmax(votes))


# --- the football ---------------------------------------------------------------------------------------

def goal_centre(goal_x: float) -> np.ndarray:
    return np.array([goal_x, PY / 2])


def shot_chance(at: np.ndarray, goal_x: float) -> float:
    """A plain shot model: the angle the goal mouth makes from where he stands, faded with distance.
    About 0.75 from six yards straight on, 0.3 from the penalty spot, 0.05 from the edge of the D."""
    a = np.array([goal_x, PY / 2 - GOAL_HALF]) - at
    b = np.array([goal_x, PY / 2 + GOAL_HALF]) - at
    angle = abs(math.atan2(a[0] * b[1] - a[1] * b[0], a @ b))
    dist = float(np.hypot(*(goal_centre(goal_x) - at)))
    return float(min(0.95, 1.6 * angle * math.exp(-dist / 14.0)))


def freedom(at: np.ndarray, defenders: list[np.ndarray], goal_x: float) -> float:
    """0 when a defender is close enough to block or challenge, 1 when the nearest is OPEN_M away. A
    defender further than BEHIND_M behind him (further from goal) can't block the finish."""
    g = goal_centre(goal_x)
    mine = float(np.hypot(*(g - at)))
    able = [q for q in defenders if float(np.hypot(*(g - q))) <= mine + BEHIND_M]
    if not able:
        return 1.0
    d = min(float(np.hypot(*(at - q))) for q in able)
    return float(np.clip((d - CLOSE_M) / (OPEN_M - CLOSE_M), 0.0, 1.0))


def goal_side_spot(man: np.ndarray, goal_x: float, gap: float = MARK_GAP_M) -> np.ndarray:
    to_goal = goal_centre(goal_x) - man
    return man + to_goal / (np.linalg.norm(to_goal) + 1e-9) * gap


def pair_markers(defs: dict[int, np.ndarray], atts: dict[int, np.ndarray], goal_x: float) -> dict[int, int]:
    """attacker id -> defender id: who should be on whom, by the cost of getting goal-side of each."""
    near = {a: p for a, p in atts.items() if np.hypot(*(goal_centre(goal_x) - p)) < DANGER_ZONE_M}
    if not near or not defs:
        return {}
    A, D = list(near), list(defs)
    C = np.array([[np.hypot(*(defs[d] - goal_side_spot(near[a], goal_x))) for d in D] for a in A])
    r, c = linear_sum_assignment(C)
    return {A[i]: D[j] for i, j in zip(r, c)}


# --- the calls ------------------------------------------------------------------------------------------

def near(tr: Tracks, t: float, pid: int, within: float = 0.5) -> np.ndarray | None:
    """A player's position at t, or at the nearest sample within `within` s where he was seen
    (players hide behind each other for a sample or two)."""
    best = None
    for f in tr.frames:
        if abs(f["t"] - t) <= within + 1e-6:
            for p in f["players"]:
                if p["id"] == pid and (best is None or abs(f["t"] - t) < best[0]):
                    best = (abs(f["t"] - t), np.array([p["x"], p["y"]]))
    return None if best is None else best[1]


def marker_of(tr: Tracks, runner: int, shot_t: float, goal_x: float, defending: int) -> int | None:
    """Who was on him in the two seconds before the shot: the defender paired with him most often."""
    votes: dict[int, int] = {}
    for f in tr.frames:
        if shot_t - 2.0 <= f["t"] <= shot_t:
            pr = pair_markers(tr.players(f, defending), tr.players(f, 1 - defending), goal_x)
            if runner in pr:
                votes[pr[runner]] = votes.get(pr[runner], 0) + 1
    return max(votes, key=votes.get) if votes else None


def lost_runner(tr: Tracks, shot_t: float, goal_x: float, defending: int, shooter: int | None) -> list[dict]:
    """The shooter (and the most dangerous other attacker) checked against his marker at the shot:
    lost if the marker is more than LOST_MARK_M off him, or the runner got goal-side of him."""
    fr = tr.at(shot_t)
    defs, atts = tr.players(fr, defending), tr.players(fr, 1 - defending)
    if not atts:
        return []
    g = goal_centre(goal_x)
    def_list = list(defs.values())
    danger = {a: shot_chance(p, goal_x) * freedom(p, def_list, goal_x) for a, p in atts.items()}
    order = sorted(danger, key=danger.get, reverse=True)
    if shooter not in atts and order:
        shooter = order[0]  # told when, not who: the attacker with the best chance is taken as the shooter
    order = [shooter] + [a for a in order if a != shooter]
    calls = []
    for a in order[:2]:
        d = marker_of(tr, a, shot_t, goal_x, defending)
        if a == shooter and defs:
            # the contest at the shot is read from that one moment, so a swapped id in a crowded
            # box can't hand it to the wrong man: the nearest defender, if he was there and level
            near_id = min(defs, key=lambda k: float(np.hypot(*(defs[k] - atts[a]))))
            q = defs[near_id]
            if float(np.hypot(*(q - atts[a]))) <= DUEL_M and float(np.hypot(*(g - q)) - np.hypot(*(g - atts[a]))) <= DUEL_AHEAD_M:
                d = near_id
        if d is None:
            continue
        me, him = near(tr, shot_t, d), atts[a]
        if me is None:
            continue
        gap = float(np.hypot(*(me - him)))
        ahead = float(np.hypot(*(g - me)) - np.hypot(*(g - him)))  # > 0: the runner is nearer goal
        if gap <= LOST_MARK_M and ahead <= BEATEN_M and not (a == shooter and gap <= DUEL_M):
            continue
        if a != shooter and danger[a] < 0.04:
            continue
        # when did it go wrong? walk back while he was still off or behind his man
        opened = fr["t"]
        for f in reversed([f for f in tr.frames if f["t"] <= shot_t]):
            m_, h_ = near(tr, f["t"], d, 0.3), near(tr, f["t"], a, 0.3)
            if m_ is None or h_ is None:
                break
            gp = float(np.hypot(*(m_ - h_)))
            ah = float(np.hypot(*(g - m_)) - np.hypot(*(g - h_)))
            if gp <= LOST_MARK_M * 0.75 and ah <= 0.0:
                break
            opened = f["t"]
        others = [q for k, q in defs.items() if k != d]
        # he lost his man (or the contest), so he didn't stop the shot: the chance he allowed is the one
        # without him, and the fix puts him goal-side of his man
        chance = shot_chance(him, goal_x) * freedom(him, others, goal_x)
        after = shot_chance(him, goal_x) * freedom(him, others + [goal_side_spot(him, goal_x)], goal_x)
        kind = "DUEL_LOST" if a == shooter and gap <= DUEL_M and ahead <= DUEL_AHEAD_M else "LOST_RUNNER"
        calls.append({"kind": kind, "who": d, "runner": a, "shooter": a == shooter, "at": fr["t"], "opened": opened,
                      "gap_m": round(gap, 1), "goal_side_by_m": round(ahead, 1), "chance": round(chance, 3),
                      "chance_fixed": round(after, 3), "where": me.round(2).tolist(), "runner_at": him.round(2).tolist(),
                      "should": goal_side_spot(him, goal_x).round(2).tolist()})
    return calls


def out_of_line(tr: Tracks, shot_t: float, goal_x: float, defending: int) -> list[dict]:
    """A defender deeper than his line who alone keeps an attacker onside, in the seconds before the shot."""
    sign = -1.0 if goal_x == 0.0 else 1.0  # depth = how near the goal line, in metres
    depth = lambda p: sign * (p[0] - PX / 2) + PX / 2  # noqa: E731
    seen: dict[tuple, list] = {}
    for fr in tr.frames:
        if not (shot_t - 4.0 <= fr["t"] <= shot_t - 0.5):
            continue
        defs, atts = tr.players(fr, defending), tr.players(fr, 1 - defending)
        if len(defs) < 4:
            continue
        line = sorted(defs.items(), key=lambda kv: -depth(kv[1]))[:4]
        median = float(np.median([depth(p) for _, p in line]))
        keeper = tr.keeper(fr, goal_x)
        for d, p in line:
            if depth(p) - median <= LATE_GAP_M:
                continue
            others = [depth(q) for k, q in defs.items() if k != d] + [depth(keeper) if keeper is not None else PX]  # no keeper seen: the goal line
            others.sort(reverse=True)
            held = others[1] if len(others) > 1 else median  # the second-last defender without him
            for a, ap in atts.items():
                if held + OFFSIDE_TOL_M < depth(ap) <= depth(p):
                    seen.setdefault((d, a), []).append((fr["t"], p, depth(p) - median, ap))
    calls = []
    for (d, a), hits in seen.items():
        if len(hits) < 3:  # under about three-quarters of a second at 0.25 s: noise, not a position
            continue
        t, p, behind, ap = hits[len(hits) // 2]
        should = p.copy()
        should[0] -= (behind - 1.0) * (-1.0 if goal_x == 0.0 else 1.0)
        calls.append({"kind": "OUT_OF_LINE", "who": d, "runner": a, "at": t, "opened": hits[0][0],
                      "behind_m": round(float(behind), 1), "where": p.round(2).tolist(), "runner_at": ap.round(2).tolist(),
                      "should": should.round(2).tolist()})
    return calls


def scorer_at(tr: Tracks, t: float, click: tuple[float, float]) -> dict | None:
    """The player the uploader clicked on at t (clip pixels): the one whose box holds the click, else
    the nearest feet within SCORER_PX."""
    fr = tr.at(t)
    best = None
    for p in fr["players"]:
        if p["role"] != "player" or p["team"] not in (0, 1):
            continue
        x0, y0, x1, y1 = p["box"]
        inside = x0 <= click[0] <= x1 and y0 <= click[1] <= y1
        d = 0.0 if inside else float(np.hypot(p["px"][0] - click[0], p["px"][1] - click[1]))
        if (inside or d <= SCORER_PX) and (best is None or d < best[0]):
            best = (d, p)
    return None if best is None else best[1]


def analyse_angle(tr: Tracks, shot: float | None, defending: int | None, click: tuple[float, float] | None = None) -> dict:
    """One camera angle: the sides, the shot and the calls, each call's share out of this angle's."""
    given_shot = shot is not None
    ball = ball_path(tr)
    on_ball = touches(tr, ball)
    how, found = {}, None
    # the attacking side is the one on the ball most; without a ball, the old guess from the line
    if defending is None and on_ball:
        votes = [sum(1 for _, _, tm in on_ball if tm == k) for k in (0, 1)]
        if votes[0] != votes[1]:
            defending, how["sides"] = int(np.argmin(votes)), f"on the ball: team 0 {votes[0]}, team 1 {votes[1]} samples"
    # the shot: the ball reaching the goal mouth, and the attacker nearest it in the samples just before
    goal_x = goal_end(tr, shot if shot is not None else float(tr.times[-1]))
    shooter = None
    if given_shot and click is not None:
        who = scorer_at(tr, shot, click)
        if who is not None:
            shooter, defending = who["id"], 1 - who["team"]
            how["sides"] = "the scorer's side attacks (marked by the uploader)"
    if shot is None:
        g = goal_centre(goal_x)

        def coming_in(t: float) -> bool:
            before = [q for u, q in ball.items() if t - 1.5 <= u < t]
            return any(np.hypot(*(q - g)) - np.hypot(*(ball[t] - g)) >= APPROACH_M for q in before)

        in_mouth = [t for t, q in sorted(ball.items())
                    if abs(q[0] - goal_x) < MOUTH_M and abs(q[1] - PY / 2) < GOAL_HALF + 2.0 and coming_in(t)]
        if in_mouth:
            arrive = in_mouth[0]
            how["goal"] = f"the ball reaches the goal mouth at {arrive:.2f} s"
            # everyone at the ball in the second before it reaches goal; the finisher is the one with the
            # best chance from where he stands (a low cross across the six-yard box reaches the goal
            # mouth too, but the crosser, out wide, has almost none)
            at_ball = []
            for t, q in ((t, q) for t, q in ball.items() if arrive - 1.0 <= t <= arrive + 0.5):
                fr = tr.at(t)
                for p in fr["players"]:
                    if p["role"] == "player" and (defending is None or p["team"] == 1 - defending):
                        if float(np.hypot(p["x"] - q[0], p["y"] - q[1])) <= SHOT_TOUCH_M:
                            at_ball.append((shot_chance(np.array([p["x"], p["y"]]), goal_x), t, p["id"], "touch"))
            # a tap-in can fall between samples: whoever is near the ball as it arrives is a candidate too
            arrive_q = ball[arrive]
            for p in tr.at(arrive)["players"]:
                if p["role"] == "player" and (defending is None or p["team"] == 1 - defending):
                    if float(np.hypot(p["x"] - arrive_q[0], p["y"] - arrive_q[1])) <= ARRIVE_NEAR_M:
                        at_ball.append((shot_chance(np.array([p["x"], p["y"]]), goal_x) - 1e-6, arrive, p["id"], "arrival"))
            if at_ball:
                _, shot, shooter, src = max(at_ball, key=lambda c: c[0])
                late = src == "arrival"
                how["shot"], found = (f"#{shooter} near the ball as it reaches goal (the touch fell between samples)" if late
                                      else f"#{shooter} at the ball just before it reaches goal"), ("arrival" if late else "touch")
            if shot is None:
                shot, how["shot"], found = arrive, "the ball reaching goal (no touch seen)", "goal"
    elif given_shot:
        if shooter is None:
            # told when, not who: an attacker seen at the ball at that moment is the scorer
            q = ball.get(min(ball, key=lambda u: abs(u - shot))) if ball else None
            if q is not None and min(abs(u - shot) for u in ball) <= 0.5:
                near_ball = [(float(np.hypot(p["x"] - q[0], p["y"] - q[1])), p) for p in tr.at(shot)["players"]
                             if p["role"] == "player" and (defending is None or p["team"] == 1 - defending)]
                if near_ball and min(near_ball, key=lambda c: c[0])[0] <= SHOT_TOUCH_M:
                    shooter = min(near_ball, key=lambda c: c[0])[1]["id"]
        found = "marked" if shooter is not None else "marked, no scorer"
    if shot is None and defending is not None:
        last = [(t, i) for t, i, tm in on_ball if tm == 1 - defending]
        if last:
            (shot, shooter), how["shot"], found = last[-1], "the attacking side's last touch", "last touch"
    shot_t = shot if shot is not None else float(tr.times[-1])
    how.setdefault("shot", "marked by the uploader" if given_shot else "the last placed sample")
    if defending is None:
        defending, how["sides"] = defending_team(tr, shot_t, goal_x), "more players nearest the goal line (no ball seen)"
    if found not in FOUND_SHOT:
        calls = []  # no shot seen: no blame from this angle
    else:
        calls = lost_runner(tr, shot_t, goal_x, defending, shooter) + out_of_line(tr, shot_t, goal_x, defending)
        for c in calls:
            c["shooter"] = c["runner"] == shooter
    # shares: each call's chance removed, out of all the calls' (an estimate, said so on the film)
    gains = []
    for c in calls:
        g = max(0.0, c.get("chance", 0) - c.get("chance_fixed", 0)) if c["kind"] in ("LOST_RUNNER", "DUEL_LOST") else 0.05
        gains.append(g if c.get("shooter") else g * OFF_BALL_WEIGHT)
    total = sum(gains) or 1.0
    for c, g in zip(calls, gains):
        c["share"] = round(100 * g / total)
        c["seg"] = tr.seg
        c["seen_touch"] = found in ("touch", "marked")
    calls.sort(key=lambda c: -c["share"])
    return {"seg": tr.seg, "from": float(tr.times[0]), "to": float(tr.times[-1]), "samples": len(tr.frames),
            "shot_t": shot_t, "found": found, "shooter": shooter, "goal_x": goal_x, "defending": defending, "how": how,
            "ball": {f"{t:.2f}": q.round(2).tolist() for t, q in sorted(ball.items())},
            "touches": [{"t": t, "id": i, "team": tm} for t, i, tm in on_ball], "calls": calls}


def to_attack(xy, goal_x: float) -> np.ndarray:
    """A pitch position turned so the attacked goal is at x = 105 (angles may see opposite ends)."""
    q = np.array(xy, float)
    return q if goal_x == PX else np.array([PX - q[0], PY - q[1]])


def merge_angles(angles: list[dict]) -> list[dict]:
    """One list of calls from every angle that saw the shot: two angles' calls on the same two players
    (matched by where they stand at the shot, within MERGE_M) are one call seen twice. A call's share is
    its angles' average, counting 0 for an angle that saw the shot but not this; then out of 100."""
    groups: list[list[dict]] = []
    for a in angles:
        for c in a["calls"]:
            me, him = to_attack(c["where"], a["goal_x"]), to_attack(c["runner_at"], a["goal_x"])
            for g in groups:
                g0 = g[0]
                if (g0["seg"] != c["seg"] and np.hypot(*(g0["_me"] - me)) <= MERGE_M and np.hypot(*(g0["_him"] - him)) <= MERGE_M
                        and all(v["seg"] != c["seg"] for v in g)):
                    g.append({**c, "_me": me, "_him": him})
                    break
            else:
                groups.append([{**c, "_me": me, "_him": him}])
    # a call on a man who didn't shoot stands only if two angles agree on it
    groups = [g for g in groups if any(v.get("shooter") for v in g) or len(g) >= 2]
    n = max(1, len(angles))
    raw = [sum(v["share"] for v in g) / n for g in groups]
    total = sum(raw) or 1.0
    merged = []
    for g, r in zip(groups, raw):
        # the angle that saw the touch itself says what happened; then the one that blames him most
        g.sort(key=lambda v: (not v.get("seen_touch"), -v["share"]))
        lead = {k: v for k, v in g[0].items() if not k.startswith("_")}
        # the kind most angles agree on (a duel in one, beaten to it in another: the lead angle's word)
        merged.append({**lead, "share": round(100 * r / total), "angles_seen": len(g), "angles_total": n,
                       "views": [{k: v for k, v in x.items() if not k.startswith("_")} for x in g]})
    merged.sort(key=lambda c: -c["share"])
    return merged


def analyse(pos_path: Path, shot: float | None, defending: int | None, click: tuple[float, float] | None = None) -> dict:
    data = json.loads(pos_path.read_text(encoding="utf8"))
    if not any(f.get("placed") for f in data["frames"]):
        raise SystemExit("no placed frames: the pitch was never found")
    segs = data.get("segments") or [{"id": None, "from": data["from"], "to": data["to"]}]
    angles, skipped = [], []
    for sg in segs:
        tr = Tracks(data, sg["id"])
        if len(tr.frames) < MIN_ANGLE_SAMPLES:
            continue
        # a marked shot belongs to the angle it was marked in; the others find their own
        mine = shot if shot is not None and sg["from"] - 0.3 <= shot <= sg["to"] + 0.3 else None
        a = analyse_angle(tr, mine, defending, click if mine is not None else None)
        (angles if a["found"] in FOUND_SHOT else skipped).append(a)
    if not angles and not skipped:
        raise SystemExit("no camera angle was long enough to read (each needs 2 s of pitch in view)")
    # no angle saw the shot: nobody is blamed, and the uploader is asked to mark it
    guess = not angles
    calls = merge_angles(angles)
    # the summary speaks for the angle the main call is named from, so its numbers match the list
    by_seg = {a["seg"]: a for a in angles}
    lead = by_seg.get(calls[0]["seg"]) if calls else None
    lead = lead or (max(angles, key=lambda a: a["samples"]) if angles else max(skipped, key=lambda a: a["samples"]))
    return {"positions": str(pos_path), "clip": data["clip"],
            "shot_t": lead["shot_t"], "shooter": lead["shooter"], "goal_x": lead["goal_x"], "defending": lead["defending"],
            "how": {**({} if guess else lead["how"]), "angles": f"{len(angles)} of {len(angles) + len(skipped)} camera angles show the shot"},
            "shot_guess": guess, "angles": angles,
            "skipped": [{k: a[k] for k in ("seg", "from", "to", "samples", "how")} for a in skipped],
            "longest": {k: lead[k] for k in ("seg", "from", "to")},
            "calls": calls}


# --- the film -------------------------------------------------------------------------------------------

def to_px(H: list, xy) -> list[float]:
    q = cv2.perspectiveTransform(np.float32([[xy]]), np.linalg.inv(np.array(H)))[0][0]
    return [round(float(q[0]), 1), round(float(q[1]), 1)]


def overlap(a: list, b: list) -> float:
    """How much of box a another box b covers (0..1)."""
    w = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    h = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    return w * h / max(1.0, (a[2] - a[0]) * (a[3] - a[1]))


def freeze_step(data: dict, view: dict, goal_x: float, sid: str, width: int, height: int) -> dict | None:
    """One call frozen in one angle: the two players ringed, the gap drawn, and the defender lifted to
    where he should have been."""
    tr = Tracks(data, view.get("seg"))
    c = view
    # frozen where it is plain to see: a second before the shot, or when it opened if that was later
    t = {"LOST_RUNNER": max(c["opened"], c["at"] - 1.0), "DUEL_LOST": c["at"]}.get(c["kind"], c["at"])
    # the sample nearest t where both are in the picture (one hides behind another for a sample or two)
    both = [f for f in tr.frames if abs(f["t"] - t) <= 0.75
            and any(p["id"] == c["who"] for p in f["players"]) and any(p["id"] == c["runner"] for p in f["players"])]
    if not both:
        return None
    fr = min(both, key=lambda f: abs(f["t"] - t))
    me = next(p for p in fr["players"] if p["id"] == c["who"])
    him = next(p for p in fr["players"] if p["id"] == c["runner"])
    should = goal_side_spot(np.array([him["x"], him["y"]]), goal_x) if c["kind"] in ("LOST_RUNNER", "DUEL_LOST") else np.array(c["should"])
    to = to_px(fr["H"], should.tolist())
    r = max(18, min(40, (me["box"][3] - me["box"][1]) * 0.35))
    pts = [me["px"], him["px"], to]
    cx, cy = np.mean([p[0] for p in pts]), np.mean([p[1] for p in pts])
    span = max(max(p[0] for p in pts) - min(p[0] for p in pts), (max(p[1] for p in pts) - min(p[1] for p in pts)) * 2) + 6 * r
    k = float(np.clip(width / span * 0.55, 1.0, 2.2))
    lab = lambda p: max(60, p[1] - 4 * r)  # noqa: E731
    marks = [
        {"ring": him["px"], "r": r, "who": f"#{him['id']}", "tone": "runner", "label_y": lab(him["px"])},
        {"ring": me["px"], "r": r, "who": f"#{me['id']}", "tone": "fault", "label_y": min(height - 60, me["px"][1] + 3 * r)},
        {"gap": [him["px"], me["px"]], "tone": "fault"},
        {"move": {"from": me["px"], "to": to}, "tone": "should"},
    ]
    # lift him out of the picture only if nobody stands across him (else the cut-out takes both)
    if all(overlap(me["box"], p["box"]) < 0.15 for p in fr["players"] if p["id"] != me["id"]):
        marks[-1]["move"]["box"] = me["box"]
    return {"id": sid, "who": c["who"], "runner": c["runner"], "kind": c["kind"], "angle": c.get("seg"),
            "seg": [max(float(tr.times[0]), fr["t"] - 1.5), min(float(tr.times[-1]), fr["t"] + 1.0)], "speed": 0.6,
            "freeze": fr["t"], "hold": 4.0, "zoom": {"center": [round(float(cx)), round(float(cy))], "k": round(k, 2)},
            "marks": marks}


MAX_FILM_CALLS = 3  # the film shows the biggest calls; the rest are in the list beside it
MAX_VIEWS = 2  # each call from at most this many angles
MOVE_S = 15.0  # the longest build-up the film plays before the first call


def film_spec(result: dict, data: dict, width: int, height: int) -> dict:
    """The analyst-film spec (film.py): the move from the first angle that shows the shot, then each
    call frozen at the moment it went wrong, from each angle that saw it."""
    goal_of = {a["seg"]: a["goal_x"] for a in result["angles"]}
    steps = []
    for n, c in enumerate(result["calls"][:MAX_FILM_CALLS]):
        for m, v in enumerate(c["views"][:MAX_VIEWS]):
            st = freeze_step(data, v, goal_of.get(v.get("seg"), result["goal_x"]), f"call{n + 1}" + (f"_{m + 1}" if m else ""), width, height)
            if st:
                st["call"], st["view"] = n, m
                steps.append(st)
        if n == 0 and not steps:
            break  # the main call can't be drawn: the film doesn't fill in with the smaller ones
    # the move: the clip as broadcast, from up to MOVE_S before the first angle's freeze (the build-up
    # often comes from an angle that never shows the shot)
    first_angle = min(result["angles"], key=lambda a: a["from"]) if result["angles"] else result["longest"]
    ends = [s["seg"][0] for s in steps if s.get("angle") == first_angle["seg"]]
    move_end = min(ends) if ends else first_angle["to"]
    start = min(f["t"] for f in data["frames"] if f.get("placed"))
    first = max(start, move_end - MOVE_S)
    lead = [{"id": "move", "kind": "move", "seg": [first, max(first + 0.5, move_end)], "speed": 1.0}] if move_end - first > 1.0 else []
    return {"clip": result["clip"], "crop": [0, 0, width, height], "steps": lead + steps}


def caption(c: dict, view: int = 0) -> str:
    if view:
        v = c["views"][view]
        return (f"The same moment from another camera angle. The tracker numbers players per angle: "
                f"#{v['who']} and #{v['runner']} here are #{c['who']} and #{c['runner']}.")
    seen = c.get("angles_seen", 1)
    tail = f" Seen from {seen} angles." if seen > 1 else ""
    return caption_kind(c) + tail


def caption_kind(c: dict) -> str:
    if c["kind"] == "DUEL_LOST":
        return (f"#{c['who']} is with #{c['runner']} ({c['gap_m']} m away) but #{c['runner']} gets there first, "
                f"{c['goal_side_by_m']} m nearer goal. First to the ball, the chance drops from {c['chance'] * 100:.0f}% "
                f"to {c['chance_fixed'] * 100:.0f}% (an estimate).")
    if c["kind"] == "LOST_RUNNER":
        return (f"#{c['who']} lets #{c['runner']} go: {c['gap_m']} m off him when the ball is hit. "
                f"Goal-side of him, the chance drops from {c['chance'] * 100:.0f}% to {c['chance_fixed'] * 100:.0f}% (an estimate).")
    return (f"#{c['who']} sits {c['behind_m']} m deeper than his back line and keeps #{c['runner']} onside. "
            f"With the line held, #{c['runner']} is offside.")


def render(result: dict, pos_path: Path) -> Path:
    from film import Clip, render_step  # the film tools load fonts and video writers: only when filming
    data = json.loads(pos_path.read_text(encoding="utf8"))
    probe = Clip(data["clip"], [0, 0, 16, 16])
    w = int(probe.cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = data.get("crop_h") or int(probe.cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    probe.cap.release()
    spec = film_spec(result, data, w - w % 2, h - h % 2)
    clip = Clip(data["clip"], spec["crop"])
    out = pos_path.parent / "film"
    out.mkdir(exist_ok=True)
    steps = []
    for s in spec["steps"]:
        info = render_step(clip, s, out / s["id"])
        c = result["calls"][s["call"]] if "call" in s else None
        view = s.get("view", 0)
        steps.append({"id": s["id"], "video": f"{s['id']}.mp4", "poster": f"{s['id']}.jpg", **info,
                      "kind": s["kind"], "who": s.get("who"), "runner": s.get("runner"), "view": view,
                      "angle": s.get("angle"), "text": caption(c, view) if c else None, "share": c["share"] if c else None})
        print(f"  {s['id']}: {info['seconds']:.1f} s")
    (out / "spec.json").write_text(json.dumps(spec, indent=1), encoding="utf8")
    (out / "film.json").write_text(json.dumps({"auto": True, "steps": steps}, indent=1), encoding="utf8")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("positions")
    ap.add_argument("--shot", type=float, default=None, help="clip second the ball is hit (default: the last placed sample)")
    ap.add_argument("--defending", type=int, choices=(0, 1), default=None, help="the defending team's number in positions.json")
    ap.add_argument("--scorer", default=None, help="x,y clip pixels of the scorer at --shot (the uploader's click)")
    ap.add_argument("--film", action="store_true", help="also draw the calls as a film")
    a = ap.parse_args()
    pos_path = Path(a.positions)
    click = tuple(float(v) for v in a.scorer.split(",")) if a.scorer else None
    result = analyse(pos_path, a.shot, a.defending, click)
    (pos_path.parent / "analysis.json").write_text(json.dumps(result, indent=1), encoding="utf8")
    for ag in result["angles"]:
        print(f"angle {ag['seg']} ({ag['from']:.2f}-{ag['to']:.2f} s): goal x = {ag['goal_x']:g}, team {ag['defending']} defending "
              f"({ag['how'].get('sides')}), shot at {ag['shot_t']:.2f} s ({ag['how']['shot']}); ball in {len(ag['ball'])} samples")
        for c in ag["calls"]:
            print(f"    {c['kind']:12s} #{c['who']} on #{c['runner']}  {c['share']}%")
    for ag in result["skipped"]:
        print(f"angle {ag['seg']} ({ag['from']:.2f}-{ag['to']:.2f} s): no shot seen ({ag['how']['shot']})")
    print("merged:")
    for c in result["calls"]:
        print(f"  {c['kind']:12s} #{c['who']} on #{c['runner']} (angle {c['seg']})  share {c['share']}%  seen from {c['angles_seen']}/{c['angles_total']}  "
              + ", ".join(f"{k} {v}" for k, v in c.items() if k in ("gap_m", "goal_side_by_m", "behind_m", "chance", "chance_fixed")))
    if not result["calls"]:
        print("  no calls: nobody was clearly off his man or out of line")
    if a.film:
        print(f"wrote {render(result, pos_path)}")


if __name__ == "__main__":
    main()
