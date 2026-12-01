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
  kind    "move" | "mistake" | "note" | "verdict"; a note is the analyst's reading with no blame,
          its words in "note": {"title": {"en": ..}, "body": {"en": ..}}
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
OUT_W = 1920  # the clip's own width: no softening on the way out
SS = 2  # drawings are made at twice the size and scaled down, so their edges are smooth
FPS = 30
TONES = {
    "fault": (255, 77, 77),
    "runner": (255, 200, 61),
    "ball": (255, 255, 255),
    "ally": (120, 200, 255),
    "should": (108, 240, 138),
}
MOVE_S = 1.6  # how long a player takes to slide to where he should have been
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
    def __init__(self, name: str, crop: list[int], clean: list | None = None):
        self.cap = cv2.VideoCapture(str(CLIPS / name))
        if not self.cap.isOpened():
            raise SystemExit(f"cannot open {CLIPS / name}")
        self.fps = self.cap.get(cv2.CAP_PROP_FPS)
        self.crop = crop  # x0, y0, x1, y1 of the picture (drops a taskbar or player controls)
        # boxes (clip pixels) painted out of every frame: a screen recording's own player buttons
        self.clean = clean or []
        x0, y0, x1, y1 = crop
        self.k = OUT_W / (x1 - x0)
        self.size = (OUT_W, int(round((y1 - y0) * self.k / 2)) * 2)

    def tidy(self, f):
        if not self.clean:
            return f
        mask = np.zeros(f.shape[:2], np.uint8)
        for x0, y0, x1, y1 in self.clean:
            mask[max(0, y0 - 2):y1 + 2, max(0, x0 - 2):x1 + 2] = 255
        return cv2.inpaint(f, mask, 4, cv2.INPAINT_TELEA)

    def full(self, t: float) -> Image.Image:
        """The picture at t at the clip's own resolution (zooms and cut-outs start from this)."""
        self.cap.set(cv2.CAP_PROP_POS_FRAMES, round(t * self.fps))
        ok, f = self.cap.read()
        if not ok:
            raise SystemExit(f"no frame at {t:.2f}s")
        x0, y0, x1, y1 = self.crop
        return Image.fromarray(cv2.cvtColor(self.tidy(f)[y0:y1, x0:x1], cv2.COLOR_BGR2RGB))

    def at(self, t: float) -> Image.Image:
        self.cap.set(cv2.CAP_PROP_POS_FRAMES, round(t * self.fps))
        ok, f = self.cap.read()
        if not ok:
            raise SystemExit(f"no frame at {t:.2f}s")
        x0, y0, x1, y1 = self.crop
        f = cv2.resize(self.tidy(f)[y0:y1, x0:x1], self.size, interpolation=cv2.INTER_AREA)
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
            f = cv2.resize(self.tidy(frame)[y0:y1, x0:x1], self.size, interpolation=cv2.INTER_AREA)
            yield cv2.cvtColor(f, cv2.COLOR_BGR2RGB)



class View:
    """Where the camera looks (rect: x, y, w, h in clip pixels) and how big it draws (ss times the output).

    pt() maps a clip pixel onto the picture; m is picture pixels per clip pixel (rings on the grass grow
    with a zoom); k is the size of lines and labels, which stay the same on screen whatever the zoom."""

    def __init__(self, clip: "Clip", rect, ss: int = 1):
        self.vx, self.vy, self.vw, self.vh = rect
        self.m = clip.size[0] / self.vw * ss
        self.k = clip.k * ss
        self.size = (clip.size[0] * ss, clip.size[1] * ss)

    def pt(self, p) -> tuple[float, float]:
        return ((p[0] - self.vx) * self.m, (p[1] - self.vy) * self.m)


def rect_for(clip: Clip, zoom, u: float):
    """The camera's rectangle u of the way (0..1) into zoom: from the whole picture to zoom["k"] closer."""
    x0, y0, x1, y1 = clip.crop
    W, H = x1 - x0, y1 - y0
    if not zoom or u <= 0:
        return (x0, y0, W, H)
    k = 1 + (zoom.get("k", 1.8) - 1) * u
    w, h = W / k, H / k
    cx = x0 + W / 2 + (zoom["center"][0] - x0 - W / 2) * u
    cy = y0 + H / 2 + (zoom["center"][1] - y0 - H / 2) * u
    return (min(max(cx - w / 2, x0), x1 - w), min(max(cy - h / 2, y0), y1 - h), w, h)


def spotlight(img: Image.Image, spots: list[tuple[float, float, float]], u: float) -> Image.Image:
    """Dim everything but the players that matter, by u (0..1)."""
    if not spots or u <= 0:
        return img
    mask = Image.new("L", img.size, 0)
    d = ImageDraw.Draw(mask)
    for x, y, r in spots:
        d.ellipse([x - r * 1.6, y - r * 3.6, x + r * 1.6, y + r * 0.9], fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(28 * img.width / 1280))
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


def starts(marks: list[dict]) -> list[float]:
    """When each drawing begins after the freeze: one after another, a moved player taking longer."""
    out, t = [], 0.15
    for m in marks:
        out.append(t)
        t += MOVE_S + 0.3 if "move" in m else 0.35
    return out


def drawn_for(marks: list[dict]) -> float:
    return (starts(marks)[-1] + (MOVE_S if "move" in marks[-1] else 0.5)) if marks else 0.0


def cutout(img: Image.Image, box) -> tuple[Image.Image, Image.Image]:
    """The player inside box (pixels of img), lifted off the grass: his picture and a soft mask."""
    crop = img.crop(tuple(int(round(v)) for v in box)).convert("RGB")
    hsv = cv2.cvtColor(np.asarray(crop), cv2.COLOR_RGB2HSV)
    # grass is green and never bright: white socks and shorts under floodlights turn yellow-green
    # but stay far brighter than the turf, so they are kept
    grass = (hsv[..., 0] >= 30) & (hsv[..., 0] <= 90) & (hsv[..., 1] >= 50) & (hsv[..., 2] >= 35) & (hsv[..., 2] <= 190)
    mask = (~grass).astype(np.uint8) * 255
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(mask)
    if n > 1:
        # the player is the biggest blob plus his own pieces (legs the grass splits off): pieces of a
        # fair size whose middle sits inside the box's middle; stray lines and others' boots go
        big = int(stats[1:, cv2.CC_STAT_AREA].max())
        w = mask.shape[1]
        keep = [i for i in range(1, n)
                if stats[i, cv2.CC_STAT_AREA] >= 0.06 * big
                and 0.15 * w <= stats[i, cv2.CC_STAT_LEFT] + stats[i, cv2.CC_STAT_WIDTH] / 2 <= 0.85 * w]
        mask = np.where(np.isin(lab, keep), 255, 0).astype(np.uint8)
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
        mask = cv2.dilate(mask, np.ones((2, 2), np.uint8))
    m = Image.fromarray(mask).filter(ImageFilter.GaussianBlur(0.8))
    return crop, m


def tag(d: ImageDraw.ImageDraw, v: View, x, y, r, colour, a, who, label_y=None, lift=120, label_x=None):
    s = v.k
    px = 1.5 * s  # one "pixel" of the label's own layout, at this drawing size
    f = font(max(15, int(26 * s * 1.3)))
    tw = d.textlength(who, font=f)
    h = f.size
    # the name tag sits at label_y (a clip pixel row, so it follows a zoom) or lift above the feet
    by = v.pt((0, label_y))[1] if label_y is not None else y - lift * v.m - h - 10 * px
    # label_x (a clip pixel column) slides the tag sideways off a crowd; the line then runs to the ring
    cx = v.pt((label_x, 0))[0] if label_x is not None else x
    bx = cx - tw / 2 - 12 * px
    pad_y = 7 * px
    d.rounded_rectangle([bx, by, bx + tw + 24 * px, by + h + 2 * pad_y], radius=int((h + 2 * pad_y) / 2), fill=(*colour, a))
    d.text((bx + 12 * px, by + pad_y + h / 2), who, font=f, fill=(12, 14, 20, a), anchor="lm")
    width = max(2, int(3 * s))
    if by < y:
        d.line([(cx, by + h + 2 * pad_y), (x, y - r * 0.42)], fill=(*colour, a), width=width)
    else:
        d.line([(cx, by), (x, y + r * 0.42)], fill=(*colour, a), width=width)


def ring(d, x, y, r, colour, a, s, dash=False):
    if dash:
        pts = [(x + r * math.cos(k / 72 * 2 * math.pi), y + r * 0.42 * math.sin(k / 72 * 2 * math.pi)) for k in range(73)]
        dashed(d, pts, (*colour, a), max(2, int(4 * s * 1.4)), on=13 * s, off=10 * s)
        return
    for w, alpha in ((9, 70), (4, 255)):
        d.ellipse([x - r, y - r * 0.42, x + r, y + r * 0.42], outline=(*colour, min(a, alpha)), width=max(2, int(w * s * 1.4)))


def draw(still: Image.Image, clip: Clip, marks: list[dict], t: float, rect=None) -> Image.Image:
    """The picture t seconds after the freeze, seen through rect: rings grow in, arrows draw
    themselves, and a player the analyst moves lifts off the footage and slides to where he should
    have been. The footage is cropped from the clip's own pixels and the drawings are made at SS
    times the size, after any zoom, so neither goes blocky."""
    rect = rect or rect_for(clip, None, 0)
    v1, vs = View(clip, rect), View(clip, rect, SS)
    x0, y0 = clip.crop[0], clip.crop[1]
    vx, vy, vw, vh = rect
    img = still.crop((vx - x0, vy - y0, vx - x0 + vw, vy - y0 + vh)).resize(clip.size, Image.LANCZOS)
    spots = [(*v1.pt(m["ring"]), m.get("r", 34) * v1.m) for m in marks if "ring" in m and m.get("tone") != "ball"]
    spots += [(*v1.pt(m["move"]["to"]), 34 * v1.m) for m in marks if "move" in m]
    img = spotlight(img, spots, ease(t / 0.5)).convert("RGBA")
    layer = Image.new("RGBA", vs.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    s = vs.k
    ghosts = []
    for m, start in zip(marks, starts(marks)):
        u = ease((t - start) / (MOVE_S if "move" in m else 0.5))
        if u <= 0:
            continue
        colour = TONES[m.get("tone", "fault")]
        if "ring" in m:
            x, y = vs.pt(m["ring"])
            r = m.get("r", 34) * vs.m * (0.6 + 0.4 * u)
            a = int(255 * u)
            ring(d, x, y, r, colour, a, s)
            if m.get("who"):
                tag(d, vs, x, y, r, colour, a, m["who"], m.get("label_y"), m.get("lift", 120), m.get("label_x"))
        elif "move" in m:
            mv = m["move"]
            (fx, fy), (tx, ty) = vs.pt(mv["from"]), vs.pt(mv["to"])
            r = mv.get("r", 30) * vs.m
            # the path, then the empty spot he should fill, then the player sliding along it
            dashed(d, partial([(fx, fy), (tx, ty)], min(1.0, u * 1.6)), (*colour, 230), max(3, int(5 * s * 1.3)), on=15 * s, off=11 * s)
            ring(d, tx, ty, r, colour, int(255 * min(1.0, u * 2)), s, dash=u < 0.999)
            if "box" in mv:  # no box: the spot alone, where players stand too close to lift one out
                ghosts.append((mv, ease((t - start - 0.3) / (MOVE_S - 0.3))))
            if u > 0.999 and m.get("who"):
                tag(d, vs, tx, ty, r, colour, 255, m["who"], m.get("label_y"), m.get("lift", 120), m.get("label_x"))
        elif "arrow" in m:
            pts = smooth([vs.pt(p) for p in m["arrow"]])
            part = partial(pts, u)
            width = max(3, int(7 * s * 1.3))
            if m.get("dash"):
                dashed(d, part, (*colour, 255), width, on=21 * s, off=15 * s)
            else:
                d.line(part, fill=(*colour, 255), width=width, joint="curve")
                for q in (part[0], part[-1]):  # round ends
                    d.ellipse([q[0] - width / 2, q[1] - width / 2, q[0] + width / 2, q[1] + width / 2], fill=(*colour, 255))
            if u > 0.98 and len(pts) > 1:
                arrowhead(d, pts[-4] if len(pts) > 4 else pts[-2], pts[-1], (*colour, 255), 26 * s * 1.3)
        elif "gap" in m:
            a_, b_ = vs.pt(m["gap"][0]), vs.pt(m["gap"][1])
            dashed(d, partial([a_, b_], u), (*colour, 255), max(3, int(5 * s * 1.3)), on=15 * s, off=11 * s)
    out = Image.alpha_composite(img, layer.resize(clip.size, Image.LANCZOS))
    for mv, u in ghosts:
        if u <= 0:
            continue
        bx0, by0, bx1, by1 = mv["box"]
        pic, mask = cutout(still, (bx0 - x0, by0 - y0, bx1 - x0, by1 - y0))
        k = v1.m * (1 + (mv.get("scale", 1.0) - 1) * u)
        size = (max(1, round(pic.width * k)), max(1, round(pic.height * k)))
        pic, mask = pic.resize(size, Image.LANCZOS), mask.resize(size, Image.LANCZOS)
        # the feet travel from where he was to where he should be; the picture keeps its feet offset
        (fx, fy), (tx, ty) = v1.pt(mv["from"]), v1.pt(mv["to"])
        foot_dx, foot_dy = (mv["from"][0] - bx0) * k, (mv["from"][1] - by0) * k
        x, y = fx + (tx - fx) * u, fy + (ty - fy) * u
        pos = (int(round(x - foot_dx)), int(round(y - foot_dy)))
        glow = Image.new("RGBA", size, (*TONES["should"], 0))
        glow.putalpha(mask.filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.GaussianBlur(1.5)).point(lambda q: int(q * 0.85)))
        out.alpha_composite(glow, (max(0, pos[0]), max(0, pos[1])))
        body = pic.convert("RGBA")
        body.putalpha(mask.point(lambda q: int(q * 0.95)))
        out.alpha_composite(body, (max(0, pos[0]), max(0, pos[1])))
    return out.convert("RGB")


class Writer:
    """H.264 MP4 through ffmpeg (pip install imageio-ffmpeg): plays in every browser, ~2-3 MB per 10 s at 1920 wide."""

    def __init__(self, path: Path, size: tuple[int, int]):
        import imageio_ffmpeg

        self.gen = imageio_ffmpeg.write_frames(
            str(path), size, fps=FPS, codec="libx264", quality=None, bitrate=None, macro_block_size=2,
            output_params=["-crf", "23", "-preset", "slow", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an"])
        self.gen.send(None)

    def write(self, rgb):
        self.gen.send(np.ascontiguousarray(rgb))

    def release(self):
        self.gen.close()


HOLD_AFTER_S = 1.0  # the player itself pauses at the settled drawing; the clip only holds a beat after it


BAR_SHARE = 0.34  # how much of the picture the caption bar covers (film.css)


def caption_side(clip: Clip, marks: list[dict], zoom) -> str:
    """Where the caption bar goes on the frozen picture: the half (top or bottom) the drawings use less."""
    v = View(clip, rect_for(clip, zoom, 1.0))
    H = clip.size[1]
    ys = []
    for m in marks:
        for key in ("ring", "gap", "arrow"):
            if key in m:
                pts = [m[key]] if key == "ring" else m[key]
                ys += [v.pt(q)[1] for q in pts]
        if "move" in m:
            ys += [v.pt(m["move"]["from"])[1], v.pt(m["move"]["to"])[1]]
        if "label_y" in m:
            ys.append(v.pt((0, m["label_y"]))[1])
    top = sum(1 for y in ys if y < H * 0.38)
    bottom = sum(1 for y in ys if y > H * 0.62)
    return "top" if bottom > top else "bottom"


def clear_of_bar(clip: Clip, zoom, side: str):
    """The zoom, aimed so the action sits in the part of the picture the caption bar leaves free:
    with the bar at the bottom the camera looks a little lower, so the players ride up the
    picture (and the other way round). The picture's own edges still stop it."""
    if not zoom:
        return zoom
    x0, y0, x1, y1 = clip.crop
    view_h = (y1 - y0) / zoom.get("k", 1.8)
    shift = BAR_SHARE / 2 * view_h * (1 if side == "bottom" else -1)
    return {**zoom, "center": [zoom["center"][0], zoom["center"][1] + shift]}


def render_step(clip: Clip, step: dict, out: Path) -> dict:
    """Write one step's clip; say how long it is and, for a freeze, the moment its drawing has
    settled (the player pauses there for the reader) and which side its caption belongs on."""
    a, b = step["seg"]
    speed = step.get("speed", 1.0)
    freeze = step.get("freeze")
    hold = min(step.get("hold", 3.0), HOLD_AFTER_S)
    marks = step.get("marks", [])
    w = Writer(out.with_suffix(".mp4"), clip.size)
    n = 0
    info: dict = {}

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
        still = clip.full(freeze)
        zoom = step.get("zoom")  # {"center": [x, y] clip pixels, "k": 1.8}: push in on the action while frozen
        settled = max(drawn_for(marks), 0.8 if zoom else 0.0) + 0.25
        info["pause_at"] = round(n / FPS + settled, 2)
        info["caption"] = step.get("caption", caption_side(clip, marks, zoom))
        zoom = clear_of_bar(clip, zoom, info["caption"])
        frames = int((settled + hold + 0.6) * FPS)
        for i in range(frames):
            t = i / FPS
            z = min(ease(t / 0.8), ease((frames / FPS - t) / 0.6)) if zoom else 0.0
            put(draw(still, clip, marks, t, rect_for(clip, zoom, z)))
        draw(still, clip, marks, 99, rect_for(clip, zoom, 1.0)).save(out.with_suffix(".jpg"), quality=88)
        if b > freeze:
            play(freeze, b)
    w.release()
    info["seconds"] = round(n / FPS, 2)
    return info


def main(spec_path: str):
    spec = json.loads(Path(spec_path).read_text(encoding="utf8"))
    match, goal = spec["match_id"], spec["goal_id"]
    clip = Clip(spec["clip"], spec.get("crop", [0, 0, 1914, 958]), spec.get("clean"))
    out_dir = PUBLIC / match / "film" / goal
    out_dir.mkdir(parents=True, exist_ok=True)
    steps = []
    for s in spec["steps"]:
        info = render_step(clip, s, out_dir / s["id"])
        dur = info["seconds"]
        steps.append({"id": s["id"], "video": f"film/{goal}/{s['id']}.mp4", "poster": f"film/{goal}/{s['id']}.jpg",
                      **info, "who": s.get("who"), "kind": s.get("kind", "mistake"),
                      "moved": any("move" in m for m in s.get("marks", [])), "note": s.get("note")})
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
