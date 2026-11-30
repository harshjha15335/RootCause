"""
Film room: a goal told on its own footage, the way a club video analyst would.

The 3D Autopsy needs every player's position several times a second, which broadcast footage
cannot give reliably. This tool skips that: it cuts the user's clip into steps, slows into each
key moment, freezes, and draws the analysis on the real picture (who, where the run went, where
the ball fell). What the viewer sees cannot be wrong about where players were, because it is the
footage itself.

    python tools/film.py <spec.json>

The spec (tools/source/<match>/film/<goal>.json) names the clip and lists steps. Each step:
  seg     [a, b]   seconds of the clip to play
  speed   playback speed (0.5 = half speed)
  freeze  second at which to stop and draw (optional)
  hold    seconds to hold the drawing (default 3)
  marks   drawings, in the clip's own pixels (1914 x 1024 for a screen recording):
          {"ring": [x, y], "r": 40, "who": "Walker", "tone": "fault|runner|ball|ally"}
            x, y is the player's feet
          {"arrow": [[x, y], ...], "tone": ..., "dash": true}
          {"gap": [[x, y], [x, y]], "tone": ...}
Writes public/showcase/<match>/film/<goal>/<step>.mp4 (H.264, through imageio-ffmpeg) and .jpg (the held frame) and a
film.json the Autopsy reads. Clips are copyrighted broadcast footage: keep the cuts short.
"""
from __future__ import annotations

import json
import math
import re
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from footage import CLIPS  # noqa: E402  (the same clips folder the footage pipeline reads)

PUBLIC = HERE.parent / "public" / "showcase"
OUT_W = 1280
FPS = 30
TONES = {
    "fault": (255, 77, 77),
    "runner": (255, 200, 61),
    "ball": (255, 255, 255),
    "ally": (120, 200, 255),
}
FONT = None
for f in ("C:/Windows/Fonts/segoeuib.ttf", "C:/Windows/Fonts/arialbd.ttf", "/System/Library/Fonts/Helvetica.ttc"):
    if Path(f).exists():
        FONT = f
        break


def font(px: int):
    return ImageFont.truetype(FONT, px) if FONT else ImageFont.load_default()


def ease(u: float) -> float:
    u = max(0.0, min(1.0, u))
    return 1 - (1 - u) ** 3


class Clip:
    def __init__(self, name: str, crop: list[int]):
        self.cap = cv2.VideoCapture(str(CLIPS / name))
        if not self.cap.isOpened():
            raise SystemExit(f"cannot open {CLIPS / name}")
        self.fps = self.cap.get(cv2.CAP_PROP_FPS)
        self.crop = crop  # x0, y0, x1, y1 of the picture (drops a taskbar or player controls)
        x0, y0, x1, y1 = crop
        self.k = OUT_W / (x1 - x0)
        self.size = (OUT_W, int(round((y1 - y0) * self.k / 2)) * 2)

    def at(self, t: float) -> Image.Image:
        self.cap.set(cv2.CAP_PROP_POS_FRAMES, round(t * self.fps))
        ok, f = self.cap.read()
        if not ok:
            raise SystemExit(f"no frame at {t:.2f}s")
        x0, y0, x1, y1 = self.crop
        f = cv2.resize(f[y0:y1, x0:x1], self.size, interpolation=cv2.INTER_AREA)
        return Image.fromarray(cv2.cvtColor(f, cv2.COLOR_BGR2RGB))

    def run(self, t0: float, t1: float, n: int):
        """n pictures evenly from t0 to t1, read in one pass (seeking every frame is very slow)."""
        self.cap.set(cv2.CAP_PROP_POS_FRAMES, round(t0 * self.fps))
        i0 = round(t0 * self.fps)
        have, frame = i0 - 1, None
        x0, y0, x1, y1 = self.crop
        for k in range(n):
            want = round((t0 + (t1 - t0) * k / n) * self.fps)
            while have < want:
                ok, f = self.cap.read()
                if not ok:
                    break
                frame, have = f, have + 1
            if frame is None:
                raise SystemExit(f"no frame at {t0:.2f}s")
            f = cv2.resize(frame[y0:y1, x0:x1], self.size, interpolation=cv2.INTER_AREA)
            yield cv2.cvtColor(f, cv2.COLOR_BGR2RGB)

    def pt(self, p) -> tuple[float, float]:
        return ((p[0] - self.crop[0]) * self.k, (p[1] - self.crop[1]) * self.k)


def spotlight(img: Image.Image, spots: list[tuple[float, float, float]], u: float) -> Image.Image:
    """Dim everything but the players that matter, by u (0..1)."""
    if not spots or u <= 0:
        return img
    mask = Image.new("L", img.size, 0)
    d = ImageDraw.Draw(mask)
    for x, y, r in spots:
        d.ellipse([x - r * 1.6, y - r * 3.6, x + r * 1.6, y + r * 0.9], fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(28))
    dark = Image.eval(img, lambda v: int(v * (1 - 0.5 * u)))
    return Image.composite(img, dark, mask)


def arrowhead(d: ImageDraw.ImageDraw, a, b, colour, size):
    ang = math.atan2(b[1] - a[1], b[0] - a[0])
    left = (b[0] - size * math.cos(ang - 0.45), b[1] - size * math.sin(ang - 0.45))
    right = (b[0] - size * math.cos(ang + 0.45), b[1] - size * math.sin(ang + 0.45))
    d.polygon([b, left, right], fill=colour)


def partial(path, u):
    """The first u (0..1) of a polyline, by length."""
    segs = [(path[i], path[i + 1]) for i in range(len(path) - 1)]
    lens = [math.dist(a, b) for a, b in segs]
    want = sum(lens) * u
    out = [path[0]]
    for (a, b), L in zip(segs, lens):
        if want >= L:
            out.append(b)
            want -= L
        else:
            f = want / L if L else 0
            out.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f))
            break
    return out


def smooth(path, n=24):
    """A gentle curve through the points (Catmull-Rom)."""
    if len(path) < 3:
        return path
    p = [path[0]] + path + [path[-1]]
    out = []
    for i in range(1, len(p) - 2):
        p0, p1, p2, p3 = p[i - 1], p[i], p[i + 1], p[i + 2]
        for s in range(n):
            t = s / n
            out.append(tuple(
                0.5 * (2 * p1[j] + (-p0[j] + p2[j]) * t + (2 * p0[j] - 5 * p1[j] + 4 * p2[j] - p3[j]) * t * t
                       + (-p0[j] + 3 * p1[j] - 3 * p2[j] + p3[j]) * t ** 3) for j in (0, 1)))
    out.append(path[-1])
    return out


def dashed(d, pts, colour, width, on=14, off=10):
    run, drawing = 0.0, True
    for a, b in zip(pts, pts[1:]):
        L = math.dist(a, b)
        pos = 0.0
        while pos < L:
            step = min((on if drawing else off) - run, L - pos)
            if drawing:
                f0, f1 = pos / L, (pos + step) / L
                d.line([(a[0] + (b[0] - a[0]) * f0, a[1] + (b[1] - a[1]) * f0),
                        (a[0] + (b[0] - a[0]) * f1, a[1] + (b[1] - a[1]) * f1)], fill=colour, width=width)
            pos += step
            run += step
            if run >= (on if drawing else off) - 1e-6:
                run, drawing = 0.0, not drawing


def draw(img: Image.Image, clip: Clip, marks: list[dict], t: float) -> Image.Image:
    """The drawing t seconds after the freeze: rings grow in, then arrows draw themselves."""
    spots = [(*clip.pt(m["ring"]), m.get("r", 34) * clip.k) for m in marks if "ring" in m and m.get("tone") != "ball"]
    img = spotlight(img, spots, ease(t / 0.5)).convert("RGBA")
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    s = clip.k
    for i, m in enumerate(marks):
        start = 0.15 + 0.35 * i
        u = ease((t - start) / 0.5)
        if u <= 0:
            continue
        colour = TONES[m.get("tone", "fault")]
        if "ring" in m:
            x, y = clip.pt(m["ring"])
            r = m.get("r", 34) * s * (0.6 + 0.4 * u)
            a = int(255 * u)
            for w, alpha in ((9, 70), (4, 255)):
                d.ellipse([x - r, y - r * 0.42, x + r, y + r * 0.42], outline=(*colour, min(a, alpha)), width=max(2, int(w * s * 1.4)))
            if m.get("who"):
                f = font(max(15, int(26 * s * 1.3)))
                tw = d.textlength(m["who"], font=f)
                h = f.size
                # the name tag sits label_y (clip pixels) up or down the picture, or lift above the feet
                by = (m["label_y"] - clip.crop[1]) * s if "label_y" in m else y - m.get("lift", 120) * s - h - 10
                bx = x - tw / 2 - 12
                d.rounded_rectangle([bx, by, bx + tw + 24, by + h + 14], radius=(h + 14) // 2, fill=(*colour, a))
                d.text((bx + 12, by + 3), m["who"], font=f, fill=(12, 14, 20, a))
                if by < y:
                    d.line([(x, by + h + 14), (x, y - r * 0.42)], fill=(*colour, a), width=max(2, int(3 * s)))
                else:
                    d.line([(x, by), (x, y + r * 0.42)], fill=(*colour, a), width=max(2, int(3 * s)))
        elif "arrow" in m:
            pts = smooth([clip.pt(p) for p in m["arrow"]])
            part = partial(pts, u)
            width = max(3, int(7 * s * 1.3))
            if m.get("dash"):
                dashed(d, part, (*colour, 255), width)
            else:
                d.line(part, fill=(*colour, 255), width=width, joint="curve")
            if u > 0.98 and len(pts) > 1:
                arrowhead(d, pts[-4] if len(pts) > 4 else pts[-2], pts[-1], (*colour, 255), 26 * s * 1.3)
        elif "gap" in m:
            a_, b_ = clip.pt(m["gap"][0]), clip.pt(m["gap"][1])
            dashed(d, partial([a_, b_], u), (*colour, 255), max(3, int(5 * s * 1.3)), on=10, off=8)
    return Image.alpha_composite(img, layer).convert("RGB")


class Writer:
    """H.264 MP4 through ffmpeg (pip install imageio-ffmpeg): plays in every browser, ~1 MB per 10 s."""

    def __init__(self, path: Path, size: tuple[int, int]):
        import imageio_ffmpeg

        self.gen = imageio_ffmpeg.write_frames(
            str(path), size, fps=FPS, codec="libx264", quality=None, bitrate=None, macro_block_size=2,
            output_params=["-crf", "27", "-preset", "slow", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an"])
        self.gen.send(None)

    def write(self, rgb):
        self.gen.send(np.ascontiguousarray(rgb))

    def release(self):
        self.gen.close()


def render_step(clip: Clip, step: dict, out: Path) -> float:
    a, b = step["seg"]
    speed = step.get("speed", 1.0)
    freeze = step.get("freeze")
    hold = step.get("hold", 3.0)
    marks = step.get("marks", [])
    w = Writer(out.with_suffix(".mp4"), clip.size)
    n = 0

    def put(img: Image.Image):
        nonlocal n
        w.write(np.asarray(img))
        n += 1

    def play(t0, t1):
        nonlocal n
        frames = max(1, int(round((t1 - t0) / speed * FPS)))
        for f in clip.run(t0, t1, frames):
            w.write(f)
            n += 1

    if freeze is None:
        play(a, b)
        clip.at(b).save(out.with_suffix(".jpg"), quality=86)
    else:
        play(a, freeze)
        still = clip.at(freeze)
        for i in range(int((hold + 0.35 * len(marks) + 0.6) * FPS)):
            put(draw(still, clip, marks, i / FPS))
        draw(still, clip, marks, 99).save(out.with_suffix(".jpg"), quality=86)
        if b > freeze:
            play(freeze, b)
    w.release()
    return n / FPS


def main(spec_path: str):
    spec = json.loads(Path(spec_path).read_text(encoding="utf8"))
    match, goal = spec["match_id"], spec["goal_id"]
    clip = Clip(spec["clip"], spec.get("crop", [0, 0, 1914, 958]))
    out_dir = PUBLIC / match / "film" / goal
    out_dir.mkdir(parents=True, exist_ok=True)
    steps = []
    for s in spec["steps"]:
        dur = render_step(clip, s, out_dir / s["id"])
        steps.append({"id": s["id"], "video": f"film/{goal}/{s['id']}.mp4", "poster": f"film/{goal}/{s['id']}.jpg",
                      "seconds": round(dur, 2), "who": s.get("who"), "kind": s.get("kind", "mistake")})
        print(f"  {s['id']}: {dur:.1f} s")
    trace = json.loads((PUBLIC / match / "traces" / f"{goal}.json").read_text(encoding="utf8"))
    meta = json.loads((PUBLIC / match / "meta.json").read_text(encoding="utf8"))
    names = {p["id"]: p["name"] for side in ("home", "away") for p in meta[side]["players"]}
    runner = {s["who"]: s.get("runner") for s in spec["steps"] if s.get("who")}
    shares = []
    for l in trace["links"]:
        chance = re.search(r"chance the move dies: ([0-9.]+)", l.get("description", ""))
        shares.append({"player_id": l["player_id"], "kind": l["bug_type"], "share": round(l["blame_percent"]),
                       "stops": l["baseline_goals"] - l["fixed_goals"], "trials": l["trials"],
                       "estimate": round(float(chance.group(1)) * 100) if chance else None,
                       "runner": runner.get(l["player_id"])})
    film = {"goal_id": goal, "scorer": trace["goal"]["player_id"], "minute": spec.get("minute"),
            "attack": meta["home" if trace["goal"]["team"] == "home" else "away"]["name"],
            "defence": meta["away" if trace["goal"]["team"] == "home" else "home"]["name"],
            "names": names, "steps": steps, "shares": shares}
    (out_dir / "film.json").write_text(json.dumps(film, indent=1, ensure_ascii=False), encoding="utf8")
    size = sum(p.stat().st_size for p in out_dir.iterdir()) / 1e6
    print(f"wrote {out_dir} ({size:.1f} MB)")


if __name__ == "__main__":
    main(sys.argv[1])
