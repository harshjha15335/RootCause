"""
The clip server: a visitor uploads a clip, the models find the pitch, the players and the ball, the
analyst finds the mistakes, and the film comes back. One clip at a time, in a queue.

    python tools/server.py [--port 8790] [--host 127.0.0.1]

    POST /api/jobs           multipart: clip (video, up to MAX_SECONDS long), shot (optional, seconds)
                             -> {"id": ..., "position": n}
    GET  /api/jobs/{id}      -> {"state": queued|running|done|failed, "stage", "progress", "position",
                                 "result": {calls, steps (with video urls), how, ...}}
    GET  /api/jobs/{id}/film/{file}   the film's videos and stills
    GET  /api/health         -> {"ok": true, "device": "cuda:0" | "cpu", "queue": n}

Uploads and results live in tools/jobs/ (git-ignored) and are deleted after KEEP_HOURS. Nothing is
sent anywhere else: the models run on this machine.
"""
from __future__ import annotations

import argparse
import json
import queue
import re
import shutil
import sys
import threading
import time
import traceback
import uuid
from pathlib import Path

import cv2
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
JOBS = HERE / "jobs"
MAX_BYTES = 400 * 1024 * 1024
MAX_SECONDS = 120.0  # the live picture and two or three replays from other cameras
MIN_SECONDS = 2.0
MAX_QUEUE = 6
KEEP_HOURS = 24
STEP_S = 0.25
ORIGINS = ["https://harshjha15335.github.io", "http://localhost:5173", "http://127.0.0.1:5173",
           "http://localhost:4173", "http://127.0.0.1:4173"]
VIDEO_TYPES = {".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"}
ID_RE = re.compile(r"^[0-9a-f]{32}$")
FILE_RE = re.compile(r"^[a-z0-9_]+\.(mp4|jpg)$")

app = FastAPI(title="RootCause clip server")
app.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=["GET", "POST"], allow_headers=["*"])


@app.middleware("http")
async def private_network(request, call_next):
    """Chrome asks before a public page (GitHub Pages) may call a server on this machine; say yes."""
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response

jobs: dict[str, dict] = {}
waiting: "queue.Queue[str]" = queue.Queue()
lock = threading.Lock()


def public(job: dict) -> dict:
    out = {k: job[k] for k in ("id", "state", "stage", "progress", "error", "seconds", "made") if k in job}
    if job["state"] == "queued":
        with lock:
            order = [j for j in list(waiting.queue)]
        out["position"] = order.index(job["id"]) + 1 if job["id"] in order else 1
    if job["state"] == "done":
        out["result"] = job["result"]
    return out


def set_job(jid: str, **kw) -> None:
    with lock:
        jobs[jid].update(kw)
        if kw.get("state") in ("done", "failed"):
            # kept on disk, so a restart doesn't lose finished results
            (JOBS / jid / "job.json").write_text(json.dumps(jobs[jid]), encoding="utf8")


def reload_jobs() -> None:
    """Finished jobs from earlier runs; unfinished ones (the server stopped mid-way) are marked failed."""
    for d in JOBS.glob("*"):
        rec = d / "job.json"
        if d.is_dir() and ID_RE.match(d.name):
            if rec.is_file():
                jobs[d.name] = json.loads(rec.read_text(encoding="utf8"))
            else:
                jobs[d.name] = {"id": d.name, "state": "failed", "stage": "failed", "progress": 0.0,
                                "error": "the server restarted while this clip was in the queue; please upload it again"}


def probe(path: Path) -> tuple[float, int, int]:
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        raise ValueError("that file isn't a video we can read")
    fps = cap.get(cv2.CAP_PROP_FPS) or 0
    n = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
    w, h = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    cap.release()
    if fps <= 0 or n <= 0:
        raise ValueError("couldn't read the video's length")
    return n / fps, w, h


def work(jid: str) -> None:
    import analyst
    import auto
    job = jobs[jid]
    folder = JOBS / jid
    clip = folder / job["file"]
    started = time.time()
    set_job(jid, state="running", stage="pitch", progress=0.0)
    seconds = job["seconds"]
    pos_dir = auto.run(str(clip), 0.0, max(0.0, seconds - 0.1), STEP_S, jid, None, True, None, out=folder / "positions",
                       progress=lambda done, total: set_job(jid, progress=round(min(1.0, done / max(1, total)) * 0.75, 3)))
    pos_path = pos_dir / "positions.json"
    set_job(jid, stage="mistakes", progress=0.78)
    click = None
    if job.get("scorer") and job.get("size"):
        # the uploader's click, as a fraction of the picture, in the clip's own pixels
        click = (job["scorer"][0] * job["size"][0], job["scorer"][1] * job["size"][1])
    result = analyst.analyse(pos_path, job.get("shot"), None, click)
    (folder / "analysis.json").write_text(json.dumps(result, indent=1), encoding="utf8")
    set_job(jid, stage="film", progress=0.82)
    film_dir = analyst.render(result, pos_path)
    film = json.loads((film_dir / "film.json").read_text(encoding="utf8"))
    placed = json.loads(pos_path.read_text(encoding="utf8"))
    frames = placed["frames"]
    steps = [{**s, "video": f"/api/jobs/{jid}/film/{s['video']}", "poster": f"/api/jobs/{jid}/film/{s['poster']}"} for s in film["steps"]]
    result_out = {
        "calls": result["calls"], "how": result["how"], "shot_t": result["shot_t"], "shooter": result.get("shooter"),
        "defending": result["defending"], "goal_x": result["goal_x"], "steps": steps,
        "placed": sum(1 for f in frames if f.get("placed")), "samples": len(frames),
        "tracks": len(placed["tracks"]), "took_s": round(time.time() - started),
        "angles": [{"seg": a["seg"], "from": a["from"], "to": a["to"], "shot_t": a["shot_t"]} for a in result["angles"]],
        # flickers between cuts (a sample or two of pitch) aren't angles anyone would count
        "angles_all": sum(1 for g in placed.get("segments", []) if g["samples"] >= analyst.MIN_ANGLE_SAMPLES) or 1,
        "shot_guess": result.get("shot_guess", False),
    }
    # the upload itself isn't needed once the film is made
    clip.unlink(missing_ok=True)
    set_job(jid, state="done", stage="done", progress=1.0, result=result_out)


def worker() -> None:
    while True:
        jid = waiting.get()
        try:
            work(jid)
        except SystemExit as e:  # the tools stop with SystemExit and a reason
            set_job(jid, state="failed", error=str(e))
        except Exception as e:  # noqa: BLE001 - one bad clip must not stop the queue
            traceback.print_exc()
            set_job(jid, state="failed", error=f"{type(e).__name__}: {e}")
        finally:
            waiting.task_done()


def sweep() -> None:
    """Delete jobs older than KEEP_HOURS (their folders and their records)."""
    while True:
        cutoff = time.time() - KEEP_HOURS * 3600
        for d in JOBS.glob("*"):
            if d.is_dir() and d.stat().st_mtime < cutoff:
                shutil.rmtree(d, ignore_errors=True)
                with lock:
                    jobs.pop(d.name, None)
        time.sleep(600)


@app.get("/api/health")
def health() -> dict:
    import torch
    return {"ok": True, "device": "cuda:0" if torch.cuda.is_available() else "cpu", "queue": waiting.qsize(),
            "max_seconds": MAX_SECONDS, "max_mb": MAX_BYTES // (1024 * 1024)}


@app.post("/api/jobs")
async def create(clip: UploadFile = File(...), shot: str | None = Form(None), scorer: str | None = Form(None)) -> dict:
    if waiting.qsize() >= MAX_QUEUE:
        raise HTTPException(503, "the queue is full; try again in a few minutes")
    ext = Path(clip.filename or "").suffix.lower()
    if ext not in VIDEO_TYPES:
        raise HTTPException(415, "upload a video file (mp4, mov, webm)")
    shot_t = None
    if shot not in (None, ""):
        try:
            shot_t = float(shot)
        except ValueError:
            raise HTTPException(422, "the shot moment must be a number of seconds")
    scorer_at = None
    if scorer not in (None, ""):
        try:
            sx, sy = (float(v) for v in scorer.split(","))
        except ValueError:
            raise HTTPException(422, "the scorer must be x,y fractions of the picture")
        if not (0 <= sx <= 1 and 0 <= sy <= 1) or shot_t is None:
            raise HTTPException(422, "click the scorer on the paused picture, after marking the shot")
        scorer_at = [sx, sy]
    jid = uuid.uuid4().hex
    folder = JOBS / jid
    folder.mkdir(parents=True)
    path = folder / f"clip{ext}"
    size = 0
    with path.open("wb") as f:
        while chunk := await clip.read(1 << 20):
            size += len(chunk)
            if size > MAX_BYTES:
                f.close()
                shutil.rmtree(folder, ignore_errors=True)
                raise HTTPException(413, f"the clip is over {MAX_BYTES // (1024 * 1024)} MB")
            f.write(chunk)
    try:
        seconds, w, h = probe(path)
    except ValueError as e:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(422, str(e))
    problem = None
    if seconds > MAX_SECONDS:
        problem = f"the clip is {seconds:.0f} s long; trim it to {MAX_SECONDS:.0f} s around the goal (its replays included)"
    elif seconds < MIN_SECONDS:
        problem = "the clip is too short"
    elif h > w:
        problem = "upload the broadcast picture in landscape (the camera needs to see the pitch lines)"
    elif w < 640:
        problem = "the video is too small to find the players; upload at least 640 pixels wide"
    elif shot_t is not None and not (0 <= shot_t <= seconds):
        problem = "the shot moment is outside the clip"
    if problem:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(422, problem)
    with lock:
        jobs[jid] = {"id": jid, "state": "queued", "stage": "queued", "progress": 0.0, "file": path.name,
                     "seconds": round(seconds, 2), "shot": shot_t, "scorer": scorer_at, "size": [w, h], "made": time.time()}
    waiting.put(jid)
    return public(jobs[jid])


@app.get("/api/jobs/{jid}")
def status(jid: str) -> dict:
    if not ID_RE.match(jid) or jid not in jobs:
        raise HTTPException(404, "no such job (results are kept for a day)")
    return public(jobs[jid])


@app.get("/api/jobs/{jid}/film/{name}")
def film_file(jid: str, name: str):
    if not ID_RE.match(jid) or not FILE_RE.match(name):
        raise HTTPException(404)
    path = JOBS / jid / "positions" / "film" / name
    if not path.is_file():
        raise HTTPException(404)
    return FileResponse(path, media_type="video/mp4" if name.endswith(".mp4") else "image/jpeg",
                        headers={"Cache-Control": "private, max-age=86400"})


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8790)
    a = ap.parse_args()
    JOBS.mkdir(exist_ok=True)
    reload_jobs()
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=sweep, daemon=True).start()
    import uvicorn
    uvicorn.run(app, host=a.host, port=a.port, log_level="info")


if __name__ == "__main__":
    main()
