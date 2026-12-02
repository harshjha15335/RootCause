"""
Automatic positions from a clip: no hand-pinned landmarks, no named players.

For each sampled frame:
  1. the pitch    PnLCalib (github.com/mguti97/PnLCalib, weights CC BY 4.0) finds the pitch lines and
                  gives the camera; from it, the homography from the picture to the pitch in metres
  2. the players  the YOLO person detector footage.py already uses
  3. positions    each player's feet through the homography, in metres (x 0..105, y 0..68); every frame
                  turned to the same end of the pitch (a calibration can come back mirrored)
  4. identities   each person followed from sample to sample (Hungarian on predicted position and shirt
                  colour, gated by running speed), so a player keeps one id while he is in the picture
  5. sides/roles  per track: two teams from shirt colour, then anyone far from both is a keeper (near a
                  goal) or an official; anyone standing off the pitch (stewards, subs) is "off"
  6. angles       a broadcast clip often shows the goal several times (live, then replays from other
                  cameras): each cut starts a new angle, and players are never followed across one

    python tools/auto.py "<clip.mp4>" <from_s> <to_s> [--step 0.5] [--name sterling]

Writes tools/auto_out/<name>/positions.json and a check sheet (positions drawn back on the footage,
beside a top-down pitch) to judge by eye. A frame the model cannot place (a close-up, the crowd)
is skipped, not guessed.

The models are git-ignored: PnLCalib's code and weights in tools/models/PnLCalib/ (SV_kp, SV_lines from
its v1.0.0 release), yolov8s.pt in tools/models/.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np
from scipy.optimize import linear_sum_assignment

HERE = Path(__file__).resolve().parent
PNL = HERE / "models" / "PnLCalib"
OUT = HERE / "auto_out"
sys.path.insert(0, str(HERE))
from footage import CLIPS, _detector, follow, people  # noqa: E402

PX, PY = 105.0, 68.0
CUT_INLIERS = 120  # fewer matched features than this between two samples: the director cut away


def overlays(w: int, h: int) -> list[list[int]]:
    """Where broadcasts put things that do not move with the camera (scoreboard, channel badge):
    left out when following the camera from one frame to the next."""
    return [[0, 0, int(w * 0.27), int(h * 0.13)], [int(w * 0.86), 0, w, int(h * 0.16)], [int(w * 0.82), int(h * 0.9), w, h]]
TEAM_COLOURS = [(235, 140, 40), (60, 200, 255), (60, 220, 120), (200, 200, 200)]  # BGR: team 0, team 1, others


class Calibrator:
    """PnLCalib loaded once: a frame in, the picture-to-pitch homography out (None if it can't place it)."""

    def __init__(self, device: str | None = None):
        import torch
        import torchvision.transforms as T
        import yaml

        # the graphics card when PyTorch can see one (the CUDA build); the CPU otherwise, ~20x slower
        device = device or ("cuda:0" if torch.cuda.is_available() else "cpu")
        self.device = device

        if not (PNL / "weights" / "SV_kp").exists():
            raise SystemExit(f"PnLCalib is not set up in {PNL} (code from its GitHub, weights SV_kp/SV_lines)")
        sys.path.insert(0, str(PNL))
        import inference as I  # PnLCalib's own module: its keypoint and line networks and the calibration
        from model.cls_hrnet import get_cls_net
        from model.cls_hrnet_l import get_cls_net as get_cls_net_l
        from utils.utils_calib import FramebyFrameCalib

        self.I, self.FramebyFrameCalib = I, FramebyFrameCalib
        I.device = device
        I.transform2 = T.Resize((540, 960))
        self.kp = get_cls_net(yaml.safe_load(open(PNL / "config" / "hrnetv2_w48.yaml")))
        self.kp.load_state_dict(torch.load(PNL / "weights" / "SV_kp", map_location=device))
        self.kp.to(device).eval()
        self.ln = get_cls_net_l(yaml.safe_load(open(PNL / "config" / "hrnetv2_w48_l.yaml")))
        self.ln.load_state_dict(torch.load(PNL / "weights" / "SV_lines", map_location=device))
        self.ln.to(device).eval()

    def homography(self, frame: np.ndarray, refine: bool = True) -> np.ndarray | None:
        """Picture -> pitch (metres, x 0..105 along the touchline, y 0..68)."""
        h, w = frame.shape[:2]
        cam = self.FramebyFrameCalib(iwidth=w, iheight=h, denormalize=True)
        try:
            params = self.I.inference(cam, frame, self.kp, self.ln, 0.3434, 0.7867, refine)
        except Exception:
            return None
        if not params or "cam_params" not in params:
            return None
        P = self.I.projection_from_cam_params(params)
        # the ground (z = 0) in PnLCalib's centred frame, shifted to corner-origin metres
        G = P[:, [0, 1, 3]] @ np.array([[1, 0, -PX / 2], [0, 1, -PY / 2], [0, 0, 1]])
        if abs(np.linalg.det(G)) < 1e-9:
            return None
        H = np.linalg.inv(G)
        return H / H[2, 2]


def plausible(H: np.ndarray, w: int, h: int) -> bool:
    """A sane placing: the bottom of the picture lands on or near the pitch, and the camera does not
    see the pitch upside down or stretched beyond a stadium's size."""
    pts = cv2.perspectiveTransform(np.float32([[[w * 0.25, h * 0.95]], [[w * 0.75, h * 0.95]], [[w * 0.5, h * 0.6]]]), H)[:, 0]
    if not np.all(np.isfinite(pts)):
        return False
    inside = [(-15 < x < PX + 15 and -15 < y < PY + 15) for x, y in pts]
    span = float(np.hypot(*(pts[0] - pts[1])))
    return all(inside) and 0.5 < span < 80


def teams_from_colours(cols: list[np.ndarray]) -> tuple[np.ndarray, list[int]]:
    """Two teams from shirt colours (Lab): two groups first, so floodlit and shaded shirts of one
    side stay together; anyone far from both centres (keepers, referee, stewards) is 'other' (2)."""
    X = np.float32(cols)
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 60, 0.3)
    _, labels, centres = cv2.kmeans(X, 2, None, crit, 8, cv2.KMEANS_PP_CENTERS)
    labels = labels.ravel()
    d = np.linalg.norm(X - centres[labels], axis=1)
    cut = max(18.0, 2.5 * float(np.median(d)))
    out = [int(lab) if dist <= cut else 2 for lab, dist in zip(labels, d)]
    # the bigger side is team 0, so runs of one clip agree
    if out.count(1) > out.count(0):
        out = [1 - t if t < 2 else 2 for t in out]
    return centres, out


MAX_MPS = 9.5  # nobody runs faster: the gate for following a player from one sample to the next
LOST_S = 1.5  # a track not seen for this long is closed (he left the picture, or was hidden too long)
COLOUR_M = 0.06  # metres of cost per unit of Lab colour difference, so a shirt change costs like a jump
# Lab weights for asking "is this shirt still his team's?": light and shade mostly change lightness (L), the
# kit's hue lives in a and b. Not used to split the teams (two blues can differ mostly in lightness).
SHIRT_W = np.array([0.35, 1.0, 1.0])
OFF_PITCH_M = 0.8  # a track whose middle position is further outside the lines than this is a steward or a sub
CUT_HIST = 0.6  # colour histograms of two samples correlating less than this: the director cut
CUT_JUMP_M = 12.0  # the view moving further than this between samples (plus a fast pan): another camera
SHEET_EVERY = 4  # keep one picture in this many for the check sheet (a long clip can't hold them all)
FLIPS = [np.diag([1.0, 1.0, 1.0]), np.array([[-1, 0, PX], [0, 1, 0], [0, 0, 1.0]]),
         np.array([[1, 0, 0], [0, -1, PY], [0, 0, 1.0]]), np.array([[-1, 0, PX], [0, -1, PY], [0, 0, 1.0]])]


def shirt_colour(f: np.ndarray, box) -> np.ndarray | None:
    """The shirt's colour in Lab: the upper body's non-grass pixels split in two groups and the bigger
    kept, unless the bigger is white (a big shirt number seen from behind) and the other covers a quarter
    of the patch, so a royal-blue back with a white number doesn't read as sky blue."""
    x0, y0, x1, y1 = map(int, box)
    h, w = y1 - y0, x1 - x0
    shirt = f[max(0, y0 + int(0.15 * h)): y0 + int(0.5 * h), max(0, x0 + int(0.2 * w)): x1 - int(0.2 * w)]
    if shirt.size == 0:
        return None
    hsv = cv2.cvtColor(shirt, cv2.COLOR_BGR2HSV).reshape(-1, 3)
    lab = cv2.cvtColor(shirt, cv2.COLOR_BGR2LAB).reshape(-1, 3).astype(np.float32)
    grass = (hsv[:, 0] > 30) & (hsv[:, 0] < 85) & (hsv[:, 1] > 60) & (hsv[:, 2] < 200)
    body = lab[~grass]
    if len(body) < 12:
        return None
    if len(body) < 40:
        return np.median(body, axis=0)
    _, labels, _ = cv2.kmeans(body, 2, None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 20, 1.0), 2, cv2.KMEANS_PP_CENTERS)
    labels = labels.ravel()
    share = np.bincount(labels, minlength=2) / len(labels)
    meds = [np.median(body[labels == k], axis=0) if share[k] else None for k in (0, 1)]
    chroma = [float(np.hypot(m[1] - 128, m[2] - 128)) if m is not None else -1 for m in meds]
    big = int(share.argmax())
    white = meds[big][0] > 170 and chroma[big] < 10
    if white and share[1 - big] >= 0.25 and not (meds[1 - big][0] > 170 and chroma[1 - big] < 10):
        return meds[1 - big]
    return meds[big]


def ball_candidates(f: np.ndarray) -> list[list[float]]:
    """Where the detector thinks the ball might be: [x, y, confidence] in picture pixels (the ball's
    lowest point). Weak and wrong ones included; the analyst picks the ball's path from them."""
    res = _detector().predict(f, imgsz=1920, classes=[32], conf=0.12, verbose=False)[0]
    return [[round(float((b[0] + b[2]) / 2), 1), round(float(b[3]), 1), round(float(c), 3)]
            for b, c in zip(res.boxes.xyxy.cpu().numpy(), res.boxes.conf.cpu().numpy())][:8]


def colour_hist(f: np.ndarray) -> np.ndarray:
    small = cv2.resize(f, (192, 108), interpolation=cv2.INTER_AREA)
    h = cv2.calcHist([cv2.cvtColor(small, cv2.COLOR_BGR2HSV)], [0, 1], None, [30, 16], [0, 180, 0, 256])
    return cv2.normalize(h, h).flatten()


def split_angles(frames: list[dict]) -> tuple[int, int]:
    """Number the camera angles (fr["seg"]) and keep each angle on one end of the pitch. A new angle
    starts after a sample with no pitch, at a cut (the picture's colours change at once), or where the
    view jumps further than any pan could move it. The pitch looks the same from both ends, so a
    calibration can come back mirrored: within an angle each homography is turned to whichever
    mirroring keeps the view nearest the last sample's. Returns (angles, frames turned)."""
    seg, fixed, last, last_t, prev_hist, placed_before = -1, 0, None, None, None, False
    for fr in frames:
        cut = prev_hist is not None and cv2.compareHist(prev_hist, fr["hist"], cv2.HISTCMP_CORREL) < CUT_HIST
        prev_hist = fr["hist"]
        if fr["H"] is None:
            fr["seg"] = None
            placed_before = False
            continue
        w, h = fr["size"]
        # several points across the lower picture: one centre point can't tell the ends apart near halfway
        probe = np.float32([[[w * a, h * b]] for a in (0.2, 0.5, 0.8) for b in (0.6, 0.9)])
        options = [F @ fr["H"] for F in FLIPS]
        spots = [cv2.perspectiveTransform(probe, H)[:, 0] for H in options]
        new = cut or not placed_before or last is None
        if not new:
            moves = [float(np.mean(np.linalg.norm(sp - last, axis=1))) for sp in spots]
            k = int(np.argmin(moves))
            if moves[k] > CUT_JUMP_M + 20.0 * (fr["t"] - last_t):
                new = True
            else:
                if k:
                    fixed += 1
                fr["H"] = options[k]
                spots[0] = spots[k]
        if new:
            seg += 1
        fr["seg"] = seg
        last, last_t, placed_before = spots[0], fr["t"], True
    return seg + 1, fixed


def follow_players(frames: list[dict]) -> list[dict]:
    """Anonymous tracks: each sample's people matched to the open tracks (Hungarian) on where each track
    should be by now (last position plus its speed) and shirt colour, gated by how far anyone can run."""
    tracks: list[dict] = []
    for i, fr in enumerate(frames):
        dets = fr.get("dets", [])
        t = fr["t"]
        open_ = [k for k, tr in enumerate(tracks) if t - tr["seen"] <= LOST_S and tr["seg"] == fr.get("seg")]
        taken = set()
        if open_ and dets:
            C = np.full((len(open_), len(dets)), 1e6)
            for a, k in enumerate(open_):
                tr = tracks[k]
                dt = t - tr["seen"]
                guess = tr["xy"] + tr["v"] * dt
                gate = MAX_MPS * dt + 1.5
                for b, d in enumerate(dets):
                    dist = float(np.hypot(*(guess - d["xy"])))
                    if dist <= gate:
                        cdiff = float(np.linalg.norm((tr["col"] - d["col"]) * SHIRT_W)) if d["col"] is not None else 20.0
                        C[a, b] = dist + COLOUR_M * cdiff
            r, c = linear_sum_assignment(C)
            for a, b in zip(r, c):
                if C[a, b] >= 1e6:
                    continue
                tr, d = tracks[open_[a]], dets[b]
                dt = t - tr["seen"]
                v = (d["xy"] - tr["xy"]) / dt if dt > 0 else tr["v"]
                tr["v"] = 0.5 * tr["v"] + 0.5 * v  # smoothed, so one wobbly box doesn't fling the guess
                tr["xy"], tr["seen"] = d["xy"], t
                if d["col"] is not None:
                    tr["cols"].append(d["col"])
                    tr["col"] = np.median(tr["cols"][-12:], axis=0)
                tr["dets"].append((i, b))
                taken.add(b)
        for b, d in enumerate(dets):
            if b not in taken:
                tracks.append({"xy": d["xy"], "v": np.zeros(2), "seen": t, "dets": [(i, b)], "seg": fr.get("seg"),
                               "cols": [d["col"]] if d["col"] is not None else [],
                               "col": d["col"] if d["col"] is not None else np.array([128.0, 128.0, 128.0])})
    return tracks


def sides_and_roles(tracks: list[dict]) -> None:
    """Teams from the tracks' shirt colours (a track's median over all its samples is steadier than one
    box), each counted as often as it was seen, with lightness down-weighted so a shaded shirt stays on
    its side. Anyone far from both teams' colours is not an outfield player: the one nearest each goal,
    if he stays near it, is that end's keeper; the rest are officials. A track whose middle position is
    off the pitch (stewards, ball boys, substitutes warming up) is 'off'."""
    for tr in tracks:
        tr["team"], tr["role"] = 2, "unknown"
        mid = np.median(tr["path"], axis=0)
        out_by = max(-mid[0], mid[0] - PX, -mid[1], mid[1] - PY)
        if out_by > OFF_PITCH_M:
            tr["role"] = "off"
    on = [tr for tr in tracks if tr["role"] != "off" and tr["cols"]]
    long = [tr for tr in on if len(tr["cols"]) >= 2]
    if len(long) < 4:
        return
    X = np.float32([np.median(tr["cols"], axis=0) for tr in long])
    weights = [len(tr["cols"]) for tr in long]
    rep = np.repeat(X, weights, axis=0)
    _, labels, centres = cv2.kmeans(rep, 2, None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 60, 0.3), 8, cv2.KMEANS_PP_CENTERS)
    near = np.linalg.norm(X[:, None] - centres[None], axis=2).argmin(axis=1)
    # each side's colour and spread from its own members (the median, so a referee in the group can't drag it)
    sides = []
    for k in (0, 1):
        members = X[near == k]
        c = np.median(members, axis=0) if len(members) else centres[k]
        spread = float(np.median(np.linalg.norm((members - c) * SHIRT_W, axis=1))) if len(members) else 0.0
        sides.append((c, max(20.0, 3.0 * spread)))
    seen = [sum(w for w, n in zip(weights, near) if n == k) for k in (0, 1)]
    swap = seen[1] > seen[0]  # the side seen most is team 0, so runs of one clip agree

    def place(tr: dict, col: np.ndarray) -> None:
        k = int(np.argmin([float(np.linalg.norm(col - c)) for c, _ in sides]))  # which side: full colour
        if float(np.linalg.norm((col - sides[k][0]) * SHIRT_W)) <= sides[k][1]:  # still that side's shirt?
            tr["team"], tr["role"] = int(1 - k if swap else k), "player"
        else:
            tr["role"] = "other"

    for tr in on:
        place(tr, np.median(tr["cols"], axis=0) if len(tr["cols"]) >= 2 else tr["cols"][0])
    others = [tr for tr in on if tr["role"] == "other"]
    for goal_x in (0.0, PX):
        near_goal = [tr for tr in others if abs(float(np.median([p[0] for p in tr["path"]])) - goal_x) < 20 and len(tr["cols"]) >= 2]
        if near_goal:
            min(near_goal, key=lambda tr: abs(float(np.median([p[0] for p in tr["path"]])) - goal_x))["role"] = "keeper"
    for tr in others:
        if tr["role"] == "other":
            tr["role"] = "official" if len(tr["cols"]) >= 2 else "unknown"


def pitch_lines() -> list[tuple[tuple[float, float], tuple[float, float]]]:
    L = [((0, 0), (PX, 0)), ((0, PY), (PX, PY)), ((0, 0), (0, PY)), ((PX, 0), (PX, PY)), ((PX / 2, 0), (PX / 2, PY))]
    for x0, s in ((0, 1), (PX, -1)):
        for d, half in ((16.5, 20.16), (5.5, 9.16)):
            L += [((x0, PY / 2 - half), (x0 + s * d, PY / 2 - half)), ((x0 + s * d, PY / 2 - half), (x0 + s * d, PY / 2 + half)),
                  ((x0 + s * d, PY / 2 + half), (x0, PY / 2 + half))]
    return L


def draw_on_frame(f: np.ndarray, H: np.ndarray, players: list[dict]) -> np.ndarray:
    """The pitch the model found, projected back onto the footage, and every placed player."""
    img = f.copy()
    G = np.linalg.inv(H)
    for a, b in pitch_lines():
        n = 30
        pts = np.float32([[[a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n]] for i in range(n + 1)])
        q = cv2.perspectiveTransform(pts, G)[:, 0]
        ok = np.all(np.isfinite(q), axis=1) & (np.abs(q) < 1e5).all(axis=1)
        q = q[ok].astype(np.int32)
        if len(q) > 1:
            cv2.polylines(img, [q], False, (255, 60, 60), 2, cv2.LINE_AA)
    for p in players:
        x, y = int(p["px"][0]), int(p["px"][1])
        cv2.circle(img, (x, y), 9, TEAM_COLOURS[p["team"]], 3, cv2.LINE_AA)
        cv2.putText(img, label(p), (x + 10, y + 26), 0, 0.8, TEAM_COLOURS[p["team"]], 2, cv2.LINE_AA)
    return img


def label(p: dict) -> str:
    return {"keeper": "GK", "official": "REF"}.get(p.get("role"), "") + str(p.get("id", ""))


def top_down(players: list[dict], scale: float = 6.0) -> np.ndarray:
    W, Hh = int(PX * scale) + 40, int(PY * scale) + 40
    img = np.full((Hh, W, 3), (40, 110, 40), np.uint8)
    for a, b in pitch_lines():
        cv2.line(img, (int(20 + a[0] * scale), int(20 + a[1] * scale)), (int(20 + b[0] * scale), int(20 + b[1] * scale)), (235, 235, 235), 1, cv2.LINE_AA)
    for p in players:
        c = (int(20 + p["x"] * scale), int(20 + p["y"] * scale))
        cv2.circle(img, c, 6, TEAM_COLOURS[p["team"]], -1, cv2.LINE_AA)
        cv2.putText(img, label(p), (c[0] + 7, c[1] - 7), 0, 0.45, (255, 255, 255), 1, cv2.LINE_AA)
    return img


_CAL: Calibrator | None = None


def calibrator() -> Calibrator:
    """One Calibrator per process: loading the models takes ~15 s, so a server keeps them."""
    global _CAL
    if _CAL is None:
        _CAL = Calibrator()
    return _CAL


def run(clip_name: str, t0: float, t1: float, step: float, name: str, crop_h: int | None, refine: bool, every: float | None,
        out: Path | None = None, progress=None) -> Path:
    """Positions for one clip (a name in the clips folder, or a full path). progress(done, total), if
    given, is told after each sample. Returns the folder written."""
    cap = cv2.VideoCapture(str(CLIPS / clip_name))
    if not cap.isOpened():
        raise SystemExit(f"cannot open {CLIPS / clip_name}")
    fps = cap.get(cv2.CAP_PROP_FPS)
    out = out or OUT / name
    out.mkdir(parents=True, exist_ok=True)
    started = time.time()
    cal = calibrator()
    # on a graphics card PnLCalib takes under a second, so every sample is calibrated (no drift);
    # on a CPU it takes 10-40 s, so once a second, with the camera followed in between
    if every is None:
        every = step if cal.device.startswith("cuda") else 1.0
    print(f"  models loaded on {cal.device} in {time.time() - started:.0f} s; calibrating every {every:g} s")

    frames = []
    t = t0
    last_cal, prev = None, None  # when PnLCalib last placed the camera; the previous sample (frame, H)
    while t <= t1 + 1e-6:
        cap.set(cv2.CAP_PROP_POS_FRAMES, round(t * fps))
        ok, f = cap.read()
        if not ok:
            break
        if crop_h:
            f = f[:crop_h]
        s0 = time.time()
        H, how = None, ""
        # between calibrations the camera is followed from the last sample: cheap, and smooth
        if prev is not None and prev[1] is not None and last_cal is not None and t - last_cal < every - 1e-6:
            M, inl = follow(prev[0], f, overlays(f.shape[1], f.shape[0]))
            if M is not None and inl >= CUT_INLIERS:
                H, how = prev[1] @ np.linalg.inv(M), f"followed ({inl} matches)"
                H = H / H[2, 2]
        if H is None:
            H, how = cal.homography(f, refine), "calibrated"
            last_cal = t
        good = H is not None and plausible(H, f.shape[1], f.shape[0])
        boxes = people(f, []) if good else []
        balls = ball_candidates(f) if good else []
        frames.append({"t": round(t, 2), "frame": f if len(frames) % SHEET_EVERY == 0 else None, "size": (f.shape[1], f.shape[0]),
                       "hist": colour_hist(f), "H": H if good else None, "boxes": boxes, "balls": balls,
                       "cols": [shirt_colour(f, b) for b in boxes], "how": how if good else "no pitch"})
        prev = (f, H if good else None)
        print(f"  {t:5.2f} s: {how if good else 'no pitch'}, {len(boxes)} people ({time.time() - s0:.1f} s)")
        if progress:
            progress(len(frames), int((t1 - t0) / step) + 1)
        t += step

    # the camera angles, each on one end of the pitch, then everyone's feet on the pitch
    n_angles, flipped = split_angles(frames)
    print(f"  {n_angles} camera angle(s)" + (f"; {flipped} frames turned to match their angle's end of the pitch" if flipped else ""))
    for fr in frames:
        fr["dets"] = []
        if fr["H"] is None:
            continue
        for b, col in zip(fr["boxes"], fr["cols"]):
            foot = ((b[0] + b[2]) / 2, b[3])
            p = cv2.perspectiveTransform(np.float32([[foot]]), fr["H"])[0][0]
            if not (-3 < p[0] < PX + 3 and -3 < p[1] < PY + 3):
                continue  # the crowd, the bench, a steward behind the line
            fr["dets"].append({"xy": np.array(p, float), "col": col, "px": foot, "box": b})

    # each player followed from sample to sample, then teams and roles per track
    tracks = follow_players(frames)
    for tr in tracks:
        tr["path"] = [frames[i]["dets"][b]["xy"] for i, b in tr["dets"]]
    sides_and_roles(tracks)
    tracks.sort(key=lambda tr: -len(tr["dets"]))
    owner = {}
    for n, tr in enumerate(tracks):
        tr["id"] = n + 1
        for i, b in tr["dets"]:
            owner[(i, b)] = tr
    roles = {}
    for tr in tracks:
        roles[tr["role"]] = roles.get(tr["role"], 0) + 1
    print(f"  {len(tracks)} tracks: " + ", ".join(f"{v} {k}" for k, v in roles.items())
          + f"; {sum(1 for tr in tracks if len(tr['dets']) >= 4)} seen in 4 or more samples")

    segments = []
    for k in range(n_angles):
        ts = [fr["t"] for fr in frames if fr.get("seg") == k]
        segments.append({"id": k, "from": ts[0], "to": ts[-1], "samples": len(ts)})
    result = {"clip": clip_name, "from": t0, "to": t1, "step": step, "crop_h": crop_h, "segments": segments, "frames": [],
              "tracks": [{"id": tr["id"], "seg": tr["seg"], "team": tr["team"], "role": tr["role"], "samples": len(tr["dets"]),
                          "colour": [round(float(c), 1) for c in tr["col"]]} for tr in tracks]}
    sheet_rows = []
    for i, fr in enumerate(frames):
        if fr["H"] is None:
            result["frames"].append({"t": fr["t"], "placed": False})
            continue
        players = []
        for b, d in enumerate(fr["dets"]):
            tr = owner[(i, b)]
            players.append({"id": tr["id"], "team": tr["team"], "role": tr["role"],
                            "x": round(float(d["xy"][0]), 2), "y": round(float(d["xy"][1]), 2),
                            "px": [round(float(d["px"][0]), 1), round(float(d["px"][1]), 1)],
                            "box": [round(float(q), 1) for q in d["box"]]})
        result["frames"].append({"t": fr["t"], "placed": True, "seg": fr["seg"], "how": fr["how"], "H": fr["H"].round(8).tolist(),
                                 "players": players, "ball_candidates": fr["balls"]})
        if fr["frame"] is None:
            continue
        on = draw_on_frame(fr["frame"], fr["H"], players)
        td = top_down(players)
        k = on.shape[0] / td.shape[0]
        row = np.hstack([on, cv2.resize(td, (int(td.shape[1] * k), on.shape[0]))])
        cv2.putText(row, f"{fr['t']:.2f} s  angle {fr['seg'] + 1}  {len(players)} players  {fr['how'].split(' (')[0]}", (20, row.shape[0] - 30), 0, 1.4, (0, 255, 255), 3, cv2.LINE_AA)
        sheet_rows.append(cv2.resize(row, (1600, int(row.shape[0] * 1600 / row.shape[1]))))
    (out / "positions.json").write_text(json.dumps(result, indent=1), encoding="utf8")
    for n in range(0, len(sheet_rows), 4):
        cv2.imwrite(str(out / f"check_{n // 4 + 1}.jpg"), np.vstack(sheet_rows[n:n + 4]), [cv2.IMWRITE_JPEG_QUALITY, 85])
    placed = sum(1 for fr in result["frames"] if fr["placed"])
    print(f"wrote {out}: {placed} of {len(frames)} frames placed, {time.time() - started:.0f} s in all")
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("clip")
    ap.add_argument("t0", type=float)
    ap.add_argument("t1", type=float)
    ap.add_argument("--step", type=float, default=0.5)
    ap.add_argument("--name", default="run")
    ap.add_argument("--crop-h", type=int, default=None, help="keep only the top rows (drop a screen recording's taskbar)")
    ap.add_argument("--fast", action="store_true", help="skip PnLCalib's refinement step")
    ap.add_argument("--every", type=float, default=None, help="run PnLCalib this often (s), following the camera in between (default: every sample on a GPU, 1 s on a CPU)")
    a = ap.parse_args()
    run(a.clip, a.t0, a.t1, a.step, a.name, a.crop_h, not a.fast, a.every)
