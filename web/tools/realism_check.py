"""Realism check for a showcase match's tracking: the numbers a performance analyst would sanity-check.

    python web/tools/realism_check.py wlb-msb-2023-11-12

Each line is a measured value and the range seen in elite men's football (team length and width
from compactness studies of top-flight matches, distances and speeds from league physical data).
Exit code 1 if any value is outside its range.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
PX, PY = 105.0, 68.0

# measured value -> (low, high) typical of elite men's matches
RANGES = {
    "team length with the ball (m)": (35, 55),
    "team length without the ball (m)": (25, 42),
    "team width with the ball (m)": (40, 62),
    "team width without the ball (m)": (30, 50),
    "back line without the ball, from own goal (m)": (25, 50),
    "outfield distance per 90 min (km)": (9.0, 12.5),
    "mean outfield speed (m/s)": (1.5, 2.3),
    "players within 2 m of each other (not the man on the ball), per frame": (0.0, 0.3),
    # beyond a human sprint: only where the source events put consecutive touches too far apart
    "player-seconds faster than 10.5 m/s, whole match": (0, 40),
}


def main(mid: str) -> int:
    d = ROOT / "web" / "public" / "showcase" / mid
    t = np.fromfile(d / "tracking.bin", dtype="<i2").reshape(-1, 49)
    pos = t[:, 2:46].reshape(-1, 22, 2) / 10.0
    poss, period = t[:, 46], t[:, 48]
    S = len(t)
    same = period[1:] == period[:-1]
    out: dict[str, list[float]] = {k: [] for k in RANGES}
    for team in (0, 1):
        idx = slice(team * 11 + 1, team * 11 + 11)
        for s in range(0, S, 2):
            p = pos[s, idx]
            length = float(p[:, 0].max() - p[:, 0].min())
            width = float(p[:, 1].max() - p[:, 1].min())
            has = poss[s] == team
            out["team length with the ball (m)" if has else "team length without the ball (m)"].append(length)
            out["team width with the ball (m)" if has else "team width without the ball (m)"].append(width)
            if not has:
                attack_right = (team == 0) == (period[s] == 1)
                back = pos[s, team * 11 + 1 : team * 11 + 5, 0]
                out["back line without the ball, from own goal (m)"].append(float(np.mean(back if attack_right else PX - back)))
    step = np.hypot(*np.diff(pos, axis=0).transpose(2, 0, 1))[same]
    outfield = np.r_[1:11, 12:22]
    minutes = same.sum() / 60
    out["outfield distance per 90 min (km)"] = list(step[:, outfield].sum(axis=0) / 1000 * 90 / minutes)
    out["mean outfield speed (m/s)"] = [float(step[:, outfield].mean())]
    gaps = np.hypot(*(pos[:, :, None] - pos[:, None]).transpose(3, 0, 1, 2))
    # the man on the ball may be closed down tight; every other pair should keep apart
    ball = t[:, 0:2] / 10.0
    on_ball = np.argmin(np.hypot(*(pos - ball[:, None, :]).transpose(2, 0, 1)), axis=1)
    gaps[np.arange(S), on_ball, :] = np.inf
    gaps[np.arange(S), :, on_ball] = np.inf
    iu = np.triu_indices(22, 1)
    out["players within 2 m of each other (not the man on the ball), per frame"] = [float((gaps[:, iu[0], iu[1]] < 2.0).sum(axis=1).mean())]
    out["player-seconds faster than 10.5 m/s, whole match"] = [float((step > 10.5).sum())]

    bad = 0
    for k, (lo, hi) in RANGES.items():
        v = float(np.median(out[k])) if out[k] else float("nan")
        ok = lo <= v <= hi
        bad += not ok
        print(f"{'ok ' if ok else 'OUT'} {k:52s} {v:7.2f}   range {lo}-{hi}")
    print(json.dumps({"possession_home_pct": round(100 * float((poss == 0).mean()), 1)}))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "wlb-msb-2023-11-12"))
