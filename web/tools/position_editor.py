"""Position editor: drag players to where the footage has them, for the showcase builder to use.

    python web/tools/position_editor.py            # then open http://localhost:8765

It reads the built showcase (tracking.bin) and the goal's measured keyframes, and saves what you
drag to source/<match>/edits/<goal_id>.json. Those edits are keyframes, in the attacking team's
attacking-right frame: build_wlb_msb_showcase.py lays them over its own keyframes on the next build
(yours win), and players move in straight lines between keyframes. Nothing here changes the site
until the showcase is rebuilt.
"""

from __future__ import annotations

import json
import sys
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_wlb_msb_showcase as b  # noqa: E402

PORT = 8765
ALLOWED_ORIGINS = {f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}"}
PAGE = Path(__file__).resolve().parent / "position_editor.html"
LEAD_S = 20  # a goal without a rebuilt play opens on the 20 seconds before it


def window(g: dict) -> tuple[int, int]:
    play = g.get("play", {})
    if "replace" in play:
        lo, hi = play["replace"]
        return lo, min(hi, g.get("foul", {}).get("second", hi) + 1)
    return g["second"] - LEAD_S, g["second"]


def state(goal_id: str) -> dict:
    g = next(x for x in b.GOALS_INFO if x["goal_id"] == goal_id)
    team = 0 if g["side"] == "home" else 1
    rows = np.fromfile(b.TARGET_DIR / "tracking.bin", dtype=np.int16).reshape(-1, b.STRIDE)
    raw, period = rows.astype(float) / 10.0, rows[:, 48]
    lo, hi = window(g)
    frames = {}
    for s in range(lo, hi + 1):
        flip = b.dm.attack_dir(team, int(period[s])) < 0
        f = lambda x, y: [round(105.0 - x, 1), round(68.0 - y, 1)] if flip else [round(x, 1), round(y, 1)]
        frames[s] = {"ball": f(*raw[s, 0:2]), "pos": [f(*raw[s, 2 + 2 * i : 4 + 2 * i]) for i in range(22)]}
    play = g.get("play", {})
    keys = {pid: {s: [x, y] for s, x, y in ks} for pid, ks in play.get("players", {}).items()}
    by_id = {p["id"]: p for p in b.ALL_PLAYERS}
    players = [
        {"pid": b.pid_of(i), "num": by_id[b.pid_of(i)]["number"], "name": by_id[b.pid_of(i)]["name"], "team": i // 11}
        for i in range(22)
    ]
    edits = b.read_edits(goal_id)
    return {
        "goals": [
            {"id": x["goal_id"], "label": f"{x['minute']}:{x['second_in_min']:02d} {x['scorer_name'].split()[-1]}"}
            for x in b.GOALS_INFO
        ],
        "goal": goal_id,
        "attack": team,
        "teams": ["Chelsea", "Manchester City"],
        "from": lo,
        "to": hi,
        "clip_offset": edits.get("clip_offset", play.get("clip_offset")),
        "players": players,
        "frames": frames,
        "keys": keys,
        "ball_keys": {s: [x, y] for s, x, y in play.get("ball", [])},
        "edits": edits,
    }


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, body: bytes, kind: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        url = urlparse(self.path)
        if url.path == "/":
            self._send(200, PAGE.read_bytes(), "text/html; charset=utf-8")
        elif url.path == "/api/state":
            goal = parse_qs(url.query).get("goal", [""])[0] or b.GOALS_INFO[0]["goal_id"]
            if not any(x["goal_id"] == goal for x in b.GOALS_INFO):
                return self._send(404, b"unknown goal", "text/plain")
            self._send(200, json.dumps(state(goal)).encode(), "application/json")
        else:
            self._send(404, b"not found", "text/plain")

    def do_POST(self) -> None:
        url = urlparse(self.path)
        if url.path != "/api/save":
            return self._send(404, b"not found", "text/plain")
        # only this editor's own page may save: a page on any other site could otherwise post a
        # "simple" (text/plain) request here and overwrite the edits while the editor runs
        if self.headers.get("Origin") not in ALLOWED_ORIGINS:
            return self._send(403, b"cross-origin save refused", "text/plain")
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() != "application/json":
            return self._send(415, b"expected application/json", "text/plain")
        goal = parse_qs(url.query).get("goal", [""])[0]
        if not any(x["goal_id"] == goal for x in b.GOALS_INFO):
            return self._send(400, b"unknown goal", "text/plain")
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        b.write_edits(goal, body)
        self._send(200, json.dumps({"saved": str(b.edits_path(goal).relative_to(b.ROOT))}).encode(), "application/json")

    def log_message(self, *args) -> None:  # quiet: one line per save is enough
        if "POST" in args[0]:
            print("saved", args[0])


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Position editor on http://localhost:{PORT}  (Ctrl+C to stop)")
    if "--no-browser" not in sys.argv:
        webbrowser.open(f"http://localhost:{PORT}")
    server.serve_forever()
