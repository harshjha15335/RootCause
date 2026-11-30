"""Footage pipeline: player positions for a goal, measured from every camera angle in its clip.

    python web/tools/footage.py sheet <goal_id>     contact sheet of the clip, one frame a second
    python web/tools/footage.py track <goal_id>     measure every angle, cross-check, write the keyframes
    python web/tools/footage.py check <goal_id>     the site's positions drawn back onto the footage
    python web/tools/footage.py bench <goal_id>     score the detectors against the spec's hand-checked feet

A goal is described once, in source/<match>/footage/<goal_id>.json (see FOOTAGE.md):

- the clip (a file in the clips folder, $ROOTCAUSE_CLIPS or the default below; clips stay out of git)
- each camera angle in it: the clip seconds it covers, how clip time maps to match seconds, and
  one or more anchor frames where pitch landmarks (flag, box and six-yard corners, posts) are
  picked in the image. Every other frame of the angle follows the camera from its nearest anchor
  by feature matching on the stands and pitch.
- who is who, once: in one angle, at one moment, each player's feet. Players are then followed
  frame to frame (a trained detector finds them, their shirt colour gives the side, position does
  the rest; never shirt numbers), and every other
  angle is matched to the first by where its players stand at the same match second.
- the football calls only the footage can settle (who marks whom, where the ball went in): they
  go to the build, which uses them for the verdict.

`track` writes source/<match>/footage/<goal_id>.keys.json: whole-second keyframes per player (the
mean of the angles that saw him), and a report of every player-second where two angles disagree
by more than DISAGREE_M. The build lays these keyframes over the model (build_wlb_msb_showcase.py,
`play.players`); the position editor can still correct any of them.

`check` draws the built positions (tracking.bin) back into the footage at the spec's check moments
(each player a ring with his number, through the inverse of the frame's calibration) beside the
same moment from above, so a wrong player shows up as a ring away from him. It writes
source/<match>/footage/<goal_id>.check.jpg for whoever reviews the goal.
"""

from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import linear_sum_assignment

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_wlb_msb_showcase as b  # noqa: E402

CLIPS = Path(os.environ.get("ROOTCAUSE_CLIPS", Path.home() / "OneDrive" / "Desktop" / "ROOTCAUSE"))
FOOTAGE_DIR = b.SOURCE_DIR / "footage"
STEP_S = 0.25  # how often each angle is sampled
MAX_MPS = 9.5  # nobody runs faster: the gate for following a player from one sample to the next
DISAGREE_M = 2.0  # two angles further apart than this on one player are reported
DROP_M = 4.0  # ...and this far apart, neither is kept for that second
# Pitch landmarks, in the attacking side's frame (it attacks x = 105; y = 68 is its right touchline)
LANDMARKS = {
    "flag_right": (105.0, 68.0), "flag_left": (105.0, 0.0),
    "box_right_goal": (105.0, 54.16), "box_right": (88.5, 54.16),
    "box_left_goal": (105.0, 13.84), "box_left": (88.5, 13.84),
    "six_right_goal": (105.0, 43.16), "six_right": (99.5, 43.16),
    "six_left_goal": (105.0, 24.84), "six_left": (99.5, 24.84),
    "post_right": (105.0, 37.66), "post_left": (105.0, 30.34),
    "spot": (94.0, 34.0), "box_mid": (88.5, 34.0),
    # the D: where the penalty arc meets the edge of the box, and its farthest point
    "d_top": (88.5, 41.31), "d_bottom": (88.5, 26.69), "d_apex": (84.85, 34.0),
}
# Pitch lines an angle may show only part of: (axis, value) in the same frame. Any points along one
# pin the camera as well as a corner would.
LINES = {
    "goal_line": ("x", 105.0), "six_front": ("x", 99.5), "box_front": ("x", 88.5),
    "six_side_right": ("y", 43.16), "six_side_left": ("y", 24.84),
    "box_side_right": ("y", 54.16), "box_side_left": ("y", 13.84),
}
# Kit colours in HSV (OpenCV: hue 0-180). Per team, set in the spec when a match needs others.
KITS = {"sky": ((85, 40, 150), (110, 200, 255)), "royal": ((105, 120, 30), (130, 255, 200))}


@dataclass
class Angle:
    name: str
    seg: tuple[float, float]
    offset: float  # match second = clip second + offset
    anchors: list[dict]
    seeds: dict | None


def spec_of(goal_id: str) -> dict:
    return json.loads((FOOTAGE_DIR / f"{goal_id}.json").read_text(encoding="utf-8"))


class Clip:
    def __init__(self, name: str):
        self.path = CLIPS / name
        self.cap = cv2.VideoCapture(str(self.path))
        if not self.cap.isOpened():
            raise SystemExit(f"cannot open {self.path} (set ROOTCAUSE_CLIPS to the clips folder)")
        self.fps = self.cap.get(cv2.CAP_PROP_FPS)
        self.n = int(self.cap.get(cv2.CAP_PROP_FRAME_COUNT))

    def at(self, t: float) -> np.ndarray:
        self.cap.set(cv2.CAP_PROP_POS_FRAMES, int(round(t * self.fps)))
        ok, f = self.cap.read()
        if not ok:
            raise ValueError(f"no frame at {t} s")
        return f


# ---------- calibration ----------

def anchor_h(anchor: dict, known: dict | None = None) -> tuple[np.ndarray, float]:
    """Image -> pitch homography from an anchor's picked landmarks; its worst error in metres.
    An angle that shows too few pitch markings also uses `players`: feet of players whose numbers
    are clear in it, placed where an angle already measured has them at that moment (`known`)."""
    names = list(anchor.get("landmarks", {}))
    img = [anchor["landmarks"][k] for k in names]
    pit = [LANDMARKS[k] for k in names]
    for pid, uv in anchor.get("players", {}).items():
        if known and pid in known:
            img.append(uv)
            pit.append(known[pid])
    if len(img) < 4:
        raise SystemExit(f"anchor at {anchor['t']}: need 4 or more landmarks or measured players, have {len(img)}")
    img, pit = np.float32(img), np.float32(pit)
    H, _ = cv2.findHomography(img, pit)
    lines = anchor.get("lines", {})
    if lines:
        # refine with the lines: every point on one must land on it, the corners on their spots, and
        # the players (placed by another angle, a moment out) only as a hint. Image coordinates are
        # scaled to about 1 first, or the fit is badly conditioned and wanders off.
        from scipy.optimize import least_squares
        n_fixed = len(names)
        T = np.array([[1e-3, 0, -1], [0, 1e-3, -0.5], [0, 0, 1]])
        G = H @ np.linalg.inv(T)
        G /= G[2, 2]
        w = np.where(np.arange(len(img)) < n_fixed, 5.0, 0.15)
        # in double precision: the optimiser's small steps vanish in OpenCV's single-precision transform
        def on(G, pts):
            q = np.c_[np.asarray(pts, float), np.ones(len(pts))] @ (G @ T).T
            return q[:, :2] / q[:, 2:]

        def resid(g):
            Gm = np.append(g, 1.0).reshape(3, 3)
            r = list(((on(Gm, img) - pit) * w[:, None]).ravel())
            for name, pts in lines.items():
                axis, value = LINES[name]
                r += list(10.0 * (on(Gm, pts)[:, 0 if axis == "x" else 1] - value))
            return np.array(r)

        G = np.append(least_squares(resid, G.ravel()[:8], x_scale="jac", max_nfev=20000).x, 1.0).reshape(3, 3)
        H = G @ T
        H /= H[2, 2]
        # its error is judged on the painted marks, which do not move; the players are reported apart
        pts_err = np.hypot(*(cv2.perspectiveTransform(img[None], H)[0] - pit).T)
        line_err = [abs(cv2.perspectiveTransform(np.float32(p)[None], H)[0][:, 0 if LINES[n][0] == "x" else 1] - LINES[n][1]).max()
                    for n, p in lines.items()]
        return H, float(max(pts_err[:n_fixed].max(initial=0.0), max(line_err)))
    err = np.hypot(*(cv2.perspectiveTransform(img[None], H)[0] - pit).T)
    return H, float(err.max())


_orb = cv2.ORB_create(4000)


def _mask(f: np.ndarray, ignore: list) -> np.ndarray:
    m = np.full(f.shape[:2], 255, np.uint8)
    for x0, y0, x1, y1 in ignore:  # scoreboard, logos, player controls: they do not move with the camera
        m[y0:y1, x0:x1] = 0
    return m


def follow(fa: np.ndarray, fb: np.ndarray, ignore: list) -> tuple[np.ndarray, int]:
    """Homography taking frame a's pixels to frame b's, from features on the stands and pitch."""
    ka, da = _orb.detectAndCompute(cv2.cvtColor(fa, cv2.COLOR_BGR2GRAY), _mask(fa, ignore))
    kb, db = _orb.detectAndCompute(cv2.cvtColor(fb, cv2.COLOR_BGR2GRAY), _mask(fb, ignore))
    m = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=True).match(da, db)
    A = np.float32([ka[x.queryIdx].pt for x in m])
    B = np.float32([kb[x.trainIdx].pt for x in m])
    M, inl = cv2.findHomography(A, B, cv2.RANSAC, 3.0)
    return M, int(inl.sum())


# ---------- detection ----------

def detect(f: np.ndarray, H: np.ndarray, kits: dict[int, str], ignore: list) -> list[tuple[int, float, float]]:
    """(team, x, y) on the pitch for every kit-coloured blob: feet at the bottom of the shorts/socks blob."""
    hsv = cv2.cvtColor(f, cv2.COLOR_BGR2HSV)
    out = []
    for team, kit in kits.items():
        lo, hi = KITS[kit]
        mk = cv2.inRange(hsv, lo, hi)
        mk[_mask(f, ignore) == 0] = 0
        mk = cv2.morphologyEx(mk, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
        mk = cv2.dilate(mk, np.ones((7, 5), np.uint8))
        n, _, st, _ = cv2.connectedComponentsWithStats(mk)
        for i in range(1, n):
            x, y, w, h, a = st[i]
            if a < 120 or h < 18:
                continue
            foot = (x + w / 2, y + h + 0.25 * h)
            p = cv2.perspectiveTransform(np.float32([[foot]]), H)[0][0]
            if 70 < p[0] < 108 and -2 < p[1] < 72:
                out.append((team, float(p[0]), float(p[1] - FOOT_BIAS_M)))
    return out


FOOT_BIAS_M = 1.1  # blobs end at the shins in the high replay; measured against hand-picked feet at 28:24

# ---------- detection with a trained detector ----------

MODELS = Path(__file__).resolve().parent / "models"  # git-ignored; yolov8s.pt from ultralytics' releases
GK = 2  # team code for a keeper (yellow): matched to the defending keeper by position
_yolo = None


def _detector():
    global _yolo
    if _yolo is None:
        from ultralytics import YOLO

        weights = MODELS / "yolov8s.pt"
        if not weights.exists():
            raise SystemExit(f"no detector at {weights}: download yolov8s.pt from github.com/ultralytics/assets releases")
        _yolo = YOLO(str(weights))
    return _yolo


def shirt_colour(f: np.ndarray, box) -> np.ndarray | None:
    """The shirt's colour in Lab: the median of the upper body's pixels that are not grass."""
    x0, y0, x1, y1 = map(int, box)
    h, w = y1 - y0, x1 - x0
    shirt = f[y0 + int(0.15 * h): y0 + int(0.5 * h), x0 + int(0.2 * w): x1 - int(0.2 * w)]
    if shirt.size == 0:
        return None
    hsv = cv2.cvtColor(shirt, cv2.COLOR_BGR2HSV).reshape(-1, 3)
    lab = cv2.cvtColor(shirt, cv2.COLOR_BGR2LAB).reshape(-1, 3).astype(float)
    grass = (hsv[:, 0] > 30) & (hsv[:, 0] < 85) & (hsv[:, 1] > 60) & (hsv[:, 2] < 200)
    body = lab[~grass]
    return np.median(body, axis=0) if len(body) >= 12 else None


def kit_refs(f: np.ndarray, boxes: list, teams: list[int]) -> dict[int, np.ndarray]:
    """Each side's shirt colour (and the keepers'), learnt from players already named in this frame:
    no colour ranges to tune, whatever the kits."""
    refs: dict[int, list] = {}
    for b, t in zip(boxes, teams):
        c = shirt_colour(f, b)
        if c is not None:
            refs.setdefault(t, []).append(c)
    return {t: np.median(v, axis=0) for t, v in refs.items()}


def kit_of(f: np.ndarray, box, refs: dict[int, np.ndarray], max_d: float = 38.0) -> int | None:
    """The side whose learnt shirt colour is nearest; None for anyone far from all (referee, steward)."""
    c = shirt_colour(f, box)
    if c is None or not refs:
        return None
    team, ref = min(refs.items(), key=lambda kv: float(np.linalg.norm(c - kv[1])))
    return team if float(np.linalg.norm(c - ref)) <= max_d else None


def people(f: np.ndarray, ignore: list) -> list[np.ndarray]:
    """Every person's box the detector finds outside the ignored overlays (feet inside the picture)."""
    res = _detector().predict(f, imgsz=1920, classes=[0], conf=0.2, verbose=False)[0]
    keep = _mask(f, ignore)
    return [b for b in res.boxes.xyxy.cpu().numpy()
            if keep[min(int(b[3]), f.shape[0] - 1), min(int((b[0] + b[2]) / 2), f.shape[1] - 1)]]


def learn_kits(f: np.ndarray, H: np.ndarray, ignore: list, named: dict[str, tuple]) -> dict[int, np.ndarray]:
    """Shirt colours from the boxes whose feet land within 1.5 m of a named player (on the pitch)."""
    boxes, teams = [], []
    for b in people(f, ignore):
        p = cv2.perspectiveTransform(np.float32([[((b[0] + b[2]) / 2, b[3])]]), H)[0][0]
        pid, d = min(((k, np.hypot(p[0] - v[0], p[1] - v[1])) for k, v in named.items()), key=lambda kv: kv[1])
        if d < 1.5:
            boxes.append(b)
            teams.append(GK if pid[1:] == "1" else (0 if pid[0] == "H" else 1))
    return kit_refs(f, boxes, teams)


def detect_people(f: np.ndarray, H: np.ndarray, refs: dict[int, np.ndarray], ignore: list) -> list[tuple[int, float, float]]:
    """(team, x, y) on the pitch for every player the detector finds: feet at the bottom of his box."""
    out = []
    for (x0, y0, x1, y1) in people(f, ignore):
        foot = ((x0 + x1) / 2, y1)
        team = kit_of(f, (x0, y0, x1, y1), refs)
        if team is None:
            continue
        p = cv2.perspectiveTransform(np.float32([[foot]]), H)[0][0]
        if 70 < p[0] < 108 and -2 < p[1] < 72:
            out.append((team, float(p[0]), float(p[1])))
    return out


# ---------- tracking ----------

def known_at(per_angle: dict, s: float) -> dict[str, tuple]:
    """Where the angles measured so far have each player at match second s (straight lines between
    whole seconds)."""
    out = {}
    for d in per_angle.values():
        for p, ks in d.items():
            s0, s1 = int(np.floor(s)), int(np.floor(s)) + 1
            if s0 in ks and s1 in ks:
                u = s - s0
                out[p] = tuple(np.array(ks[s0]) * (1 - u) + np.array(ks[s1]) * u)
            elif round(s) in ks:
                out[p] = ks[round(s)]
    return out


def angle_frames(clip: Clip, ang: Angle, ignore: list, per_angle: dict | None = None) -> list[tuple[float, np.ndarray, np.ndarray]]:
    """(clip second, frame, image->pitch H) for every sample of the angle."""
    anchors = [(a["t"], *anchor_h(a, known_at(per_angle or {}, a["t"] + ang.offset))) for a in ang.anchors]
    for t, _, err in anchors:
        if err > 0.6:
            print(f"  ! {ang.name} anchor {t}: landmarks off by {err:.2f} m, check them")
    frames = {t: clip.at(t) for t, *_ in anchors}
    out = []
    t = ang.seg[0]
    while t <= ang.seg[1] + 1e-6:
        ta, Ha, _ = min(anchors, key=lambda a: abs(a[0] - t))
        f = clip.at(t)
        H = Ha if abs(t - ta) < 1e-6 else Ha @ follow(f, frames[ta], ignore)[0]
        out.append((round(t, 3), f, H))
        t += STEP_S
    return out


def link(samples: list[tuple[float, list]], start: dict[str, tuple[float, float]], t0: float, offset: float) -> dict[str, dict[float, tuple]]:
    """Follow each named player through the samples, forward and back from t0, by team and the
    fastest anyone can run. A player not found in a sample coasts (not recorded) until he is."""
    by_t = dict(samples)
    times = sorted(by_t)
    tracks: dict[str, dict[float, tuple]] = {p: {} for p in start}
    for direction in (1, -1):
        last = {p: (t0, np.array(xy)) for p, xy in start.items()}
        seq = [t for t in times if (t >= t0 if direction > 0 else t < t0)]
        seq = seq if direction > 0 else seq[::-1]
        for t in seq:
            dets = by_t[t]
            for team in (0, 1):
                P = [p for p in last if (p[0] == "H") == (team == 0)]
                D = [d for d in dets if d[0] == team]
                if not P or not D:
                    continue
                C = np.array([[np.hypot(*(last[p][1] - np.array(d[1:]))) for d in D] for p in P])
                gate = np.array([[MAX_MPS * abs(t - last[p][0]) + 1.2 for _ in D] for p in P])
                r, c = linear_sum_assignment(np.where(C <= gate, C, 1e6))
                for i, j in zip(r, c):
                    if C[i, j] <= gate[i, j]:
                        last[P[i]] = (t, np.array(D[j][1:]))
                        tracks[P[i]][t] = tuple(D[j][1:])
    for p, xy in start.items():
        tracks[p][t0] = tuple(xy)
    return tracks


def to_seconds(tracks: dict[str, dict[float, tuple]], offset: float) -> dict[str, dict[int, tuple]]:
    """Whole match seconds: the mean of a player's samples within a quarter second of each."""
    out: dict[str, dict[int, tuple]] = {}
    for p, ts in tracks.items():
        for t, xy in ts.items():
            s = t + offset
            k = round(s)
            if abs(s - k) <= STEP_S / 2 + 1e-6:
                out.setdefault(p, {}).setdefault(k, []).append(xy)
    return {p: {k: tuple(np.mean(v, axis=0).round(1)) for k, v in d.items()} for p, d in out.items()}


def track(goal_id: str) -> None:
    sp = spec_of(goal_id)
    clip = Clip(sp["clip"])
    kits = {0: sp.get("kits", {}).get("home", "royal"), 1: sp.get("kits", {}).get("away", "sky")}
    ignore = sp.get("ignore", [])
    detector = sp.get("detector", "yolo")  # "colour": the kit-colour blobs, without the trained detector
    keeper = sp.get("keeper")  # the defending keeper's id, followed by his yellow shirt
    angles = [Angle(a["name"], tuple(a["seg"]), a["offset"], a["anchors"], a.get("seeds")) for a in sp["angles"]]
    per_angle: dict[str, dict[str, dict[int, tuple]]] = {}
    for ang in angles:
        print(f"{ang.name}: clip {ang.seg[0]}-{ang.seg[1]} s = match {ang.seg[0] + ang.offset:.1f}-{ang.seg[1] + ang.offset:.1f}")
        fr = angle_frames(clip, ang, ignore, per_angle)
        named = None
        if ang.seeds:
            # who is who, picked once: feet in the image at the seed moment
            ts = ang.seeds["t"]
            H0 = next(H for t, _, H in fr if abs(t - ts) < 1e-6)
            named = {p: tuple(map(float, cv2.perspectiveTransform(np.float32([[xy]]), H0)[0][0])) for p, xy in ang.seeds["players"].items()}
        if detector == "colour":
            samples = [(t, detect(f, H, kits, ignore)) for t, f, H in fr]
        else:
            # learn both kits (and the keeper's) from players already named in one of this angle's frames
            tk, fk, Hk = (next(x for x in fr if abs(x[0] - ang.seeds["t"]) < 1e-6) if named
                          else min(fr, key=lambda x: abs(x[0] - ang.anchors[0]["t"])))
            refs = learn_kits(fk, Hk, ignore, named or known_at(per_angle, tk + ang.offset))
            if len(refs) < 2:
                raise SystemExit(f"{ang.name}: could not learn the kits from the named players at {tk} s")
            samples = [(t, detect_people(f, H, refs, ignore)) for t, f, H in fr]
        if named:
            start, t0 = named, ang.seeds["t"]
        else:
            # identities from an angle already measured: whoever stands where they stood
            start = match_identities(per_angle, samples, ang)
            t0 = start.pop("__t")
        tracks = link(samples, start, t0, ang.offset)
        if keeper:
            # the defending keeper: his shirt colour, in front of his own goal
            # (within 8 m of the middle of his goal, nearest to where he just was)
            last = np.array((104.0, 34.0))
            for t, dets in sorted(samples):
                gk = [np.array(d[1:]) for d in dets if d[0] == GK and np.hypot(d[1] - 105.0, d[2] - 34.0) < 8.0]
                if gk:
                    last = min(gk, key=lambda p: float(np.hypot(*(p - last))))
                    tracks.setdefault(keeper, {})[t] = tuple(map(float, last))
        per_angle[ang.name] = to_seconds(tracks, ang.offset)
        seen = sum(len(v) for v in per_angle[ang.name].values())
        print(f"  {len(start)} players followed, {seen} player-seconds")
    merged, report = merge(per_angle)
    for p, ks in sp.get("extra", {}).items():
        if p == "about":
            continue
        for sec, x, y in ks:  # read by hand where no detector can see: they win
            merged.setdefault(p, {})[int(sec)] = (x, y)
    hold = sp.get("hold", {})
    keys = {p: sorted((s, *xy) for s, xy in d.items()) for p, d in merged.items()}
    for p, ks in keys.items():
        if hold.get("before") is not None and ks:
            ks.insert(0, (hold["before"], *ks[0][1:]))
        if hold.get("after") is not None and ks and ks[-1][0] < hold["after"]:
            ks.append((hold["after"], *ks[-1][1:]))
    out = {"goal_id": goal_id, "players": keys, "disagreements": report, "angles": list(per_angle)}
    path = FOOTAGE_DIR / f"{goal_id}.keys.json"
    path.write_text(json.dumps(out, indent=1) + "\n", encoding="utf-8")
    print(f"[OK] {path.name}: {len(keys)} players; {len(report)} player-seconds where angles disagree by > {DISAGREE_M} m")
    for r in report[:12]:
        print("   ", r)


def match_identities(per_angle: dict, samples: list, ang: Angle) -> dict:
    """Name this angle's players from an angle already measured: at the first moment both saw,
    each detection takes the name of the player standing nearest (one-to-one, by team). The moment
    where the most players can be named wins."""
    best: dict = {}
    for t, dets in samples:
        ref = known_at(per_angle, t + ang.offset)
        start = {"__t": t}
        for team in (0, 1):
            P = [p for p in ref if (p[0] == "H") == (team == 0)]
            D = [x for x in dets if x[0] == team]
            if not P or not D:
                continue
            C = np.array([[np.hypot(ref[p][0] - x[1], ref[p][1] - x[2]) for x in D] for p in P])
            r, c = linear_sum_assignment(C)
            for i, j in zip(r, c):
                if C[i, j] < 2.5:
                    start[P[i]] = (D[j][1], D[j][2])
        if len(start) > len(best):
            best = start
    if len(best) > 7:
        return best
    raise SystemExit(f"{ang.name}: no moment shared with a measured angle; give it seeds")


def merge(per_angle: dict) -> tuple[dict, list]:
    """One position per player-second: the mean of the angles that saw him, and where they differ."""
    merged: dict[str, dict[int, tuple]] = {}
    report = []
    names = list(per_angle)
    pids = {p for d in per_angle.values() for p in d}
    for p in sorted(pids):
        secs = {s for d in per_angle.values() for s in d.get(p, {})}
        for s in sorted(secs):
            seen = [(n, per_angle[n][p][s]) for n in names if s in per_angle[n].get(p, {})]
            gap = max((float(np.hypot(*(np.array(u) - np.array(v)))) for _, u in seen for _, v in seen), default=0.0)
            if gap > DISAGREE_M:
                report.append({"player": p, "second": s, "gap_m": round(gap, 1), "dropped": gap > DROP_M,
                               "angles": {n: [round(float(c), 1) for c in v] for n, v in seen}})
            if gap > DROP_M:
                continue  # one angle has the wrong man here: the seconds either side carry him
            xy = np.mean([v for _, v in seen], axis=0)
            # a corner taker stands just off the pitch; the evidence format keeps everyone on it
            merged.setdefault(p, {})[s] = (round(float(np.clip(xy[0], 0, 105)), 1), round(float(np.clip(xy[1], 0, 68)), 1))
    return merged, report


# ---------- review ----------

def sheet(goal_id: str) -> None:
    sp = spec_of(goal_id)
    clip = Clip(sp["clip"])
    tiles = []
    for s in range(int(clip.n / clip.fps)):
        f = cv2.resize(clip.at(s), (480, 270))
        cv2.putText(f, f"{s}s", (8, 30), 0, 0.9, (0, 255, 255), 2)
        tiles.append(f)
    while len(tiles) % 4:
        tiles.append(np.zeros_like(tiles[0]))
    img = np.vstack([np.hstack(tiles[i:i + 4]) for i in range(0, len(tiles), 4)])
    path = FOOTAGE_DIR / f"{goal_id}.sheet.jpg"
    cv2.imwrite(str(path), img, [cv2.IMWRITE_JPEG_QUALITY, 80])
    print(f"[OK] {path}")


def built_frame(s: float) -> tuple[np.ndarray, np.ndarray]:
    """Ball and the 22 players at a fractional match second, from the built tracking.bin
    (raw frame: the caller flips it into the attacking side's frame)."""
    r = np.fromfile(b.TARGET_DIR / "tracking.bin", dtype=np.int16).reshape(-1, b.STRIDE).astype(float) / 10.0
    s0 = int(np.floor(s))
    u = s - s0
    row = r[s0] * (1 - u) + r[min(s0 + 1, len(r) - 1)] * u
    return row[0:2], row[2:46].reshape(22, 2), int(round(r[s0, 48] * 10))  # the period is not in decimetres


def check(goal_id: str) -> None:
    sp = spec_of(goal_id)
    clip = Clip(sp["clip"])
    ignore = sp.get("ignore", [])
    g = next(x for x in b.GOALS_INFO if x["goal_id"] == goal_id)
    team = 0 if g["side"] == "home" else 1
    by_id = {p["id"]: p for p in b.ALL_PLAYERS}
    rows = []
    for c in sp["check"]:
        ang = next(a for a in sp["angles"] if a["name"] == c["angle"])
        A = Angle(ang["name"], tuple(ang["seg"]), ang["offset"], ang["anchors"], None)
        keys = json.loads((FOOTAGE_DIR / f"{goal_id}.keys.json").read_text(encoding="utf-8"))["players"]
        measured = {"all": {p: {int(k[0]): (k[1], k[2]) for k in ks} for p, ks in keys.items()}}
        ta, Ha, _ = min(((a["t"], *anchor_h(a, known_at(measured, a["t"] + A.offset))) for a in A.anchors), key=lambda a: abs(a[0] - c["t"]))
        f = clip.at(c["t"])
        H = Ha if abs(c["t"] - ta) < 1e-6 else Ha @ follow(f, clip.at(ta), ignore)[0]
        Hinv = np.linalg.inv(H)
        s = c["t"] + A.offset
        ball, pos, period = built_frame(s)
        flip = b.dm.attack_dir(team, period) < 0
        P = lambda xy: (105.0 - xy[0], 68.0 - xy[1]) if flip else (xy[0], xy[1])
        over = f.copy()
        for i in range(22):
            x, y = P(pos[i])
            if x < 75:
                continue
            u, v = cv2.perspectiveTransform(np.float32([[(x, y + FOOT_BIAS_M * 0)]]), Hinv)[0][0]
            col = (255, 80, 30) if i < 11 else (120, 230, 255)
            cv2.circle(over, (int(u), int(v)), 16, col, 3)
            cv2.putText(over, str(by_id[b.pid_of(i)]["number"]), (int(u) - 12, int(v) + 34), 0, 0.8, col, 2)
        bx, by = P(ball)
        u, v = cv2.perspectiveTransform(np.float32([[(bx, by)]]), Hinv)[0][0]
        cv2.drawMarker(over, (int(u), int(v)), (0, 255, 255), cv2.MARKER_TILTED_CROSS, 22, 3)
        cv2.putText(over, f"{c['angle']} {c['t']} s = match {s:.1f}  {c.get('label', '')}", (20, f.shape[0] - 30), 0, 1.0, (0, 255, 255), 2)
        rows.append(np.hstack([cv2.resize(over, (1120, 600)), above(pos, ball, flip, by_id, s)]))
    path = FOOTAGE_DIR / f"{goal_id}.check.jpg"
    cv2.imwrite(str(path), np.vstack(rows), [cv2.IMWRITE_JPEG_QUALITY, 82])
    print(f"[OK] {path}")


def above(pos, ball, flip, by_id, s) -> np.ndarray:
    """The same moment from above, goal on the left and the right touchline on top, as the high camera."""
    img = np.full((600, 560, 3), (40, 110, 40), np.uint8)
    P = lambda x, y: (int((105 - x) * 20 + 20), int((68 - y) * 7.5 + 40))
    for a, c in [((105, 0), (105, 68)), ((88.5, 13.84), (88.5, 54.16)), ((88.5, 13.84), (105, 13.84)), ((88.5, 54.16), (105, 54.16)),
                 ((99.5, 24.84), (99.5, 43.16)), ((99.5, 24.84), (105, 24.84)), ((99.5, 43.16), (105, 43.16)), ((105, 68), (80, 68))]:
        cv2.line(img, P(*a), P(*c), (255, 255, 255), 1)
    cv2.line(img, P(105, 30.34), P(105, 37.66), (0, 255, 255), 4)
    for i in range(22):
        x, y = pos[i]
        if flip:
            x, y = 105 - x, 68 - y
        if x < 79:
            continue
        cv2.circle(img, P(x, y), 9, (160, 40, 20) if i < 11 else (240, 200, 150), -1)
        cv2.putText(img, str(by_id[b.pid_of(i)]["number"]), (P(x, y)[0] - 8, P(x, y)[1] + 4), 0, 0.38, (255, 255, 255) if i < 11 else (0, 0, 0), 1)
    bx, by = ball
    if flip:
        bx, by = 105 - bx, 68 - by
    cv2.circle(img, P(bx, by), 5, (0, 255, 255), -1)
    cv2.putText(img, f"site at {s:.1f}", (10, 590), 0, 0.6, (255, 255, 255), 1)
    return img


def bench(goal_id: str) -> None:
    """How well each detector finds the players picked by hand (`truth` in the spec): the share it finds
    within 1.5 m on the right side, and how far off those are."""
    sp = spec_of(goal_id)
    clip = Clip(sp["clip"])
    ignore = sp.get("ignore", [])
    kits = {0: sp.get("kits", {}).get("home", "royal"), 1: sp.get("kits", {}).get("away", "sky")}
    frames = []
    for tr in sp["truth"]["frames"]:
        ang = next(a for a in sp["angles"] if a["name"] == tr["angle"])
        ta, Ha, _ = min(((a["t"], *anchor_h(a)) for a in ang["anchors"] if "players" not in a), key=lambda a: abs(a[0] - tr["t"]))
        f = clip.at(tr["t"])
        H = Ha if abs(tr["t"] - ta) < 1e-6 else Ha @ follow(f, clip.at(ta), ignore)[0]
        frames.append((f, H, tr["players"]))
    refs = learn_kits(frames[0][0], frames[0][1], ignore, frames[0][2])
    for name, run in (("colour blobs", lambda f, H: detect(f, H, kits, ignore)), ("detector", lambda f, H: detect_people(f, H, refs, ignore))):
        errs, miss = [], []
        for f, H, truth in frames:
            dets = run(f, H)
            for pid, (x, y) in truth.items():
                side = GK if pid[1:] == "1" else (0 if pid[0] == "H" else 1)
                d = min((float(np.hypot(x - a, y - b)) for t, a, b in dets if t == side), default=99.0)
                (errs.append(d) if d <= 1.5 else miss.append(pid))
        n = len(errs) + len(miss)
        print(f"{name:13s} found {len(errs)}/{n} ({100 * len(errs) / n:.0f}%) within 1.5 m; "
              f"median {np.median(errs):.2f} m, 90% within {np.percentile(errs, 90):.2f} m; missed {', '.join(miss) or 'none'}")


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("sheet", "track", "check", "bench"):
        print(__doc__)
        raise SystemExit(2)
    FOOTAGE_DIR.mkdir(parents=True, exist_ok=True)
    {"sheet": sheet, "track": track, "check": check, "bench": bench}[sys.argv[1]](sys.argv[2])
