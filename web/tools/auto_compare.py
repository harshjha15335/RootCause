"""
How far the automatic positions (tools/auto.py) are from a goal measured by hand (footage.py keys).

    python tools/auto_compare.py <auto_out/name/positions.json> <goal_id> <angle offset s>

The offset turns clip seconds into match seconds (the footage spec's angle offset). The pitch is
symmetric, so the automatic frame may be the hand frame mirrored: all four mirrorings are tried and
the closest kept. For each sample, every hand-measured player is matched to the nearest automatic
one of either team (Hungarian), and the distances are reported.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
from scipy.optimize import linear_sum_assignment

HERE = Path(__file__).resolve().parent
PX, PY = 105.0, 68.0


def hand_at(keys: dict, s: float) -> dict[str, tuple[float, float]]:
    out = {}
    for pid, ks in keys["players"].items():
        ks = sorted(ks)
        for (s0, x0, y0), (s1, x1, y1) in zip(ks, ks[1:]):
            if s0 <= s <= s1:
                u = (s - s0) / (s1 - s0) if s1 > s0 else 0
                out[pid] = (x0 + (x1 - x0) * u, y0 + (y1 - y0) * u)
                break
    return out


def main(pos_path: str, goal_id: str, offset: float) -> None:
    auto = json.loads(Path(pos_path).read_text(encoding="utf8"))
    keys = json.loads((HERE / "source" / "wlb-msb-2023-11-12" / "footage" / f"{goal_id}.keys.json").read_text(encoding="utf8"))
    mirrors = {"as is": lambda x, y: (x, y), "flip x": lambda x, y: (PX - x, y), "flip y": lambda x, y: (x, PY - y), "flip both": lambda x, y: (PX - x, PY - y)}
    best = None
    for mname, m in mirrors.items():
        per = []
        for fr in auto["frames"]:
            if not fr.get("placed"):
                continue
            hand = hand_at(keys, offset + fr["t"])
            if len(hand) < 3 or not fr["players"]:
                continue
            A = np.array([m(p["x"], p["y"]) for p in fr["players"]])
            names = list(hand)
            Hd = np.array(list(hand.values()))
            D = np.linalg.norm(Hd[:, None] - A[None], axis=2)
            r, c = linear_sum_assignment(D)
            pairs = [(names[i], fr["players"][j], D[i, j]) for i, j in zip(r, c)]
            per.append((fr["t"], fr.get("how", ""), D[r, c], pairs))
        if per:
            med = float(np.median(np.concatenate([d for _, _, d, _ in per])))
            if best is None or med < best[0]:
                best = (med, mname, per)
    if best is None:
        raise SystemExit("no overlapping samples")
    med, mname, per = best
    print(f"frame: {mname}")
    for t, how, d, _ in per:
        print(f"  {t:5.2f} s  {how.split(' (')[0]:10s}  {len(d):2d} players  median {np.median(d):4.1f} m  within 2 m: {np.mean(d < 2) * 100:3.0f}%")
    alld = np.concatenate([d for _, _, d, _ in per])
    # identities: is each hand-measured player one automatic track all the way, and on one side?
    if any("id" in p for _, _, _, pairs in per for _, p, _ in pairs):
        ids: dict[str, list] = {}
        for _, _, _, pairs in per:
            for name, p, dist in pairs:
                if dist < 2.5:
                    ids.setdefault(name, []).append((p.get("id"), p.get("team"), p.get("role")))
        kept = switches = 0
        side_votes: dict[str, dict] = {"H": {}, "A": {}}
        for name, seq in sorted(ids.items()):
            main = max(set(s[0] for s in seq), key=[s[0] for s in seq].count)
            kept += sum(1 for s in seq if s[0] == main)
            switches += sum(1 for a, b in zip(seq, seq[1:]) if a[0] != b[0])
            role = max(set(s[2] for s in seq), key=[s[2] for s in seq].count)
            team = max(set(s[1] for s in seq), key=[s[1] for s in seq].count)
            if role == "player":
                side_votes[name[0]][team] = side_votes[name[0]].get(team, 0) + 1
            print(f"  {name:4s} track {main} ({role}, team {team}): {sum(1 for s in seq if s[0] == main)}/{len(seq)} samples, ids seen {sorted(set(s[0] for s in seq))}")
        total = sum(len(v) for v in ids.values())
        print(f"identity: {kept / total * 100:.0f}% of matched samples on the player's main track, {switches} switches; sides {side_votes}")
    print(f"all: median {np.median(alld):.2f} m, within 1 m {np.mean(alld < 1) * 100:.0f}%, within 2 m {np.mean(alld < 2) * 100:.0f}%, over {len(alld)} player-samples")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], float(sys.argv[3]))
