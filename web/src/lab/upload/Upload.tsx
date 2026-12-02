import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "../autopsy/autopsy.css";
import "../film/film.css";
import { IconAgain, IconPause, IconPlay } from "../film/icons";
import "./upload.css";
import "./words";

/**
 * Your clip: a visitor uploads a goal, the clip server (web/tools/server.py) finds the pitch, the
 * players and the ball, the analyst finds who lost whom, and the film comes back drawn the way the
 * analyst films are. The server runs the models; the browser only uploads and plays.
 *
 * The server's address: ?clips=<url> on the page, else VITE_CLIP_API at build time, else this
 * machine (http://127.0.0.1:8790), for a demo with the server running locally.
 */

type Call = {
  kind: "LOST_RUNNER" | "DUEL_LOST" | "OUT_OF_LINE";
  who: number;
  runner: number;
  share: number;
  gap_m?: number;
  goal_side_by_m?: number;
  behind_m?: number;
  chance?: number;
  chance_fixed?: number;
  shooter?: boolean;
  angles_seen?: number;
  angles_total?: number;
};
type Step = { id: string; video: string; poster: string; kind: string; seconds: number; pause_at?: number; text?: string | null; share?: number | null; who?: number | null; runner?: number | null; view?: number };
type Result = { calls: Call[]; steps: Step[]; how: Record<string, string>; shot_t: number; placed: number; samples: number; tracks: number; took_s: number; angles?: { seg: number | null }[]; angles_all?: number; shot_guess?: boolean };
type Job = { id: string; state: "queued" | "running" | "done" | "failed"; stage: string; progress: number; position?: number; error?: string; seconds?: number; result?: Result };
type Health = { ok: boolean; device: string; queue: number; max_seconds: number; max_mb: number };

const clipApi = (): string => {
  const q = new URLSearchParams(location.hash.split("?")[1] ?? location.search).get("clips");
  const env = (import.meta as { env?: Record<string, string> }).env?.VITE_CLIP_API;
  return (q || env || "http://127.0.0.1:8790").replace(/\/$/, "");
};

const JOB_KEY = "rc.clipJob";
const read = () => {
  try { return sessionStorage.getItem(JOB_KEY); } catch { return null; }
};
const keep = (id: string | null) => {
  try { if (id) sessionStorage.setItem(JOB_KEY, id); else sessionStorage.removeItem(JOB_KEY); } catch { /* private mode */ }
};

export function Upload() {
  const { t } = useTranslation();
  const api = useMemo(clipApi, []);
  const [health, setHealth] = useState<Health | null | "down">(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [shot, setShot] = useState<number | null>(null);
  // the scorer, clicked on the paused picture, as fractions of its width and height
  const [scorer, setScorer] = useState<[number, number] | null>(null);
  const [picking, setPicking] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [drag, setDrag] = useState(false);
  const local = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    let live = true;
    fetch(`${api}/api/health`).then((r) => r.json()).then((h) => live && setHealth(h)).catch(() => live && setHealth("down"));
    return () => { live = false; };
  }, [api]);

  // a job survives a reload of the page (the server keeps it for a day)
  useEffect(() => {
    const id = read();
    if (id) fetch(`${api}/api/jobs/${id}`).then((r) => (r.ok ? r.json() : null)).then((j) => j && setJob(j)).catch(() => undefined);
  }, [api]);

  useEffect(() => {
    if (!job || job.state === "done" || job.state === "failed") return;
    const id = setInterval(() => {
      fetch(`${api}/api/jobs/${job.id}`).then((r) => r.json()).then(setJob).catch(() => undefined);
    }, 1500);
    return () => clearInterval(id);
  }, [api, job]);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const choose = (f: File | undefined) => {
    if (!f) return;
    setError(null);
    if (!f.type.startsWith("video/")) { setError(t("clip.err.type")); return; }
    if (health && health !== "down" && f.size > health.max_mb * 1024 * 1024) { setError(t("clip.err.size", { mb: health.max_mb })); return; }
    setFile(f);
    setShot(null);
    setScorer(null);
    setPicking(false);
    setPreview(URL.createObjectURL(f));
  };

  const send = async () => {
    if (!file) return;
    setSending(true);
    setError(null);
    const body = new FormData();
    body.append("clip", file);
    if (shot != null) body.append("shot", shot.toFixed(2));
    if (shot != null && scorer) body.append("scorer", `${scorer[0].toFixed(4)},${scorer[1].toFixed(4)}`);
    try {
      const r = await fetch(`${api}/api/jobs`, { method: "POST", body });
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail ?? r.statusText);
      setJob(j);
      keep(j.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const reset = () => {
    keep(null);
    setJob(null);
    setFile(null);
    setShot(null);
    setScorer(null);
    setPicking(false);
    setPreview(null);
    setError(null);
  };

  const down = health === "down";
  return (
    <div className="clip-page mx-auto w-full max-w-[1100px] px-4 pb-24 pt-8 sm:px-6 sm:pt-12">
      <p className="autopsy-eyebrow"><i aria-hidden />{t("clip.eyebrow")}</p>
      <h1 className="mt-3 font-display text-[30px] font-extrabold leading-[1.08] text-chalk sm:text-[44px]">{t("clip.title")}</h1>
      <p className="mt-3 max-w-[62ch] text-[16px] leading-relaxed text-chalk-dim">{t("clip.lead")}</p>

      {down && (
        <div role="status" className="clip-note mt-6">
          <b>{t("clip.down.title")}</b>
          <p>{t("clip.down.body")}</p>
        </div>
      )}

      {job ? (
        <JobView job={job} api={api} onAgain={reset} />
      ) : (
        <section className="mt-8 grid gap-6 lg:grid-cols-[1.25fr_1fr]">
          <div>
            {!preview ? (
              <label
                className={`clip-drop ${drag ? "is-drag" : ""} ${down ? "is-off" : ""}`}
                onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => { e.preventDefault(); setDrag(false); choose(e.dataTransfer.files[0]); }}
              >
                <input type="file" accept="video/*" className="sr-only" disabled={down} onChange={(e) => choose(e.target.files?.[0])} />
                <svg width="34" height="34" viewBox="0 0 24 24" aria-hidden><path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                <b>{t("clip.drop")}</b>
                <span>{t("clip.limits", { s: health && health !== "down" ? health.max_seconds : 120, mb: health && health !== "down" ? health.max_mb : 400 })}</span>
              </label>
            ) : (
              <div className="clip-preview">
                <div className="relative">
                  <video ref={local} src={preview} controls={!picking} muted playsInline className="w-full rounded-xl bg-black"
                    onSeeking={() => { if (shot != null && !picking) { setShot(null); setScorer(null); } }} />
                  {picking && (
                    <button
                      type="button"
                      aria-label={t("clip.pickScorer")}
                      className="clip-pick"
                      onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        setScorer([(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]);
                        setPicking(false);
                      }}
                    >
                      <span>{t("clip.pickScorer")}</span>
                    </button>
                  )}
                  {scorer && !picking && <i aria-hidden className="clip-dot" style={{ left: `${scorer[0] * 100}%`, top: `${scorer[1] * 100}%` }} />}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="clip-btn is-ghost rc-press"
                    onClick={() => {
                      const v = local.current;
                      if (!v) return;
                      v.pause();
                      setShot(Number(v.currentTime.toFixed(2)));
                      setScorer(null);
                      setPicking(true);
                    }}
                  >
                    {t("clip.markShot")}
                  </button>
                  {shot != null && (
                    <span className="clip-pill">
                      {scorer ? t("clip.shotAndScorer", { s: shot.toFixed(1) }) : t("clip.shotAt", { s: shot.toFixed(1) })}
                      <button type="button" aria-label={t("clip.clearShot")} onClick={() => { setShot(null); setScorer(null); setPicking(false); }}>×</button>
                    </span>
                  )}
                  <button type="button" className="clip-btn is-ghost rc-press ml-auto" onClick={reset}>{t("clip.other")}</button>
                </div>
              </div>
            )}
            {error && <p role="alert" className="mt-3 text-[14px] text-flare">{error}</p>}
            <button type="button" disabled={!file || sending || down} onClick={send} className="clip-btn mt-5 w-full rc-press sm:w-auto">
              {sending ? t("clip.sending") : t("clip.go")}
            </button>
          </div>
          <aside className="clip-how">
            <h2 className="font-display text-[18px] font-bold text-chalk">{t("clip.how.title")}</h2>
            <ol>
              {(["pitch", "players", "ball", "calls", "film"] as const).map((k, i) => (
                <li key={k}><b className="tabular-nums">{i + 1}</b><span>{t(`clip.how.${k}`)}</span></li>
              ))}
            </ol>
            <p className="clip-small">{t("clip.how.tips")}</p>
          </aside>
        </section>
      )}
    </div>
  );
}

function JobView({ job, api, onAgain }: { job: Job; api: string; onAgain: () => void }) {
  const { t } = useTranslation();
  if (job.state === "failed") {
    return (
      <div className="clip-note mt-8" role="alert">
        <b>{t("clip.failed")}</b>
        <p>{job.error}</p>
        <button type="button" className="clip-btn mt-4 rc-press" onClick={onAgain}>{t("clip.again")}</button>
      </div>
    );
  }
  if (job.state !== "done" || !job.result) {
    const stages = ["pitch", "mistakes", "film"];
    const here = job.state === "queued" ? -1 : stages.indexOf(job.stage);
    return (
      <div className="clip-progress mt-8" role="status" aria-live="polite">
        <p className="font-display text-[20px] font-bold text-chalk">
          {job.state === "queued" ? t("clip.queued", { n: job.position ?? 1 }) : t(`clip.stage.${job.stage}`)}
        </p>
        <div className="clip-bar"><i style={{ transform: `scaleX(${Math.max(0.02, job.progress)})` }} /></div>
        <ol className="clip-stages">
          {stages.map((s, i) => (
            <li key={s} className={i < here ? "is-done" : i === here ? "is-here" : ""}>{t(`clip.stage.${s}`)}</li>
          ))}
        </ol>
        <p className="clip-small mt-3">{t("clip.wait")}</p>
      </div>
    );
  }
  return <Film result={job.result} api={api} onAgain={onAgain} />;
}

function Film({ result, api, onAgain }: { result: Result; api: string; onAgain: () => void }) {
  const { t } = useTranslation();
  const steps = result.steps;
  const [n, setN] = useState(0);
  // bumped every time a step is chosen, so choosing the step already on screen restarts it
  const [take, setTake] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [reading, setReading] = useState(false);
  const [done, setDone] = useState(false);
  const [progress, setProgress] = useState(0);
  const held = useRef(false);
  const video = useRef<HTMLVideoElement>(null);
  const step = steps[n];
  const calls = result.calls;

  const goTo = useCallback((i: number) => {
    held.current = false;
    setReading(false);
    setDone(false);
    setProgress(0);
    setPlaying(true);
    setN(Math.max(0, Math.min(steps.length - 1, i)));
    setTake((x) => x + 1);
  }, [steps.length]);

  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.currentTime = 0;
    v.play().catch(() => setPlaying(false));
  }, [n, take]);

  const resume = () => {
    setReading(false);
    setPlaying(true);
    video.current?.play().catch(() => undefined);
  };

  const toggle = () => {
    const v = video.current;
    if (!v) return;
    if (done) { goTo(0); return; }
    if (reading) { resume(); return; }
    if (v.paused) { v.play().catch(() => undefined); setPlaying(true); }
    else { v.pause(); setPlaying(false); }
  };

  /** the first step that shows call k (its main angle) */
  const stepOfCall = (c: Call) => steps.findIndex((s) => s.kind !== "move" && !s.view && s.who === c.who && s.runner === c.runner);

  const title = (s: Step) => {
    if (s.kind === "move") return t("clip.film.move");
    if (s.view) return t("clip.film.again");
    return t(`clip.kind.${s.kind}`, { who: `#${s.who}`, runner: `#${s.runner}` });
  };
  const label = (s: Step) => (s.kind === "move" ? t("clip.film.k") : s.view ? t("clip.film.again") : `#${s.who}`);
  const stopped = !playing || done;

  return (
    <section className="mt-8">
      {result.shot_guess && (
        <div role="status" className="clip-note mb-6">
          <b>{t("clip.guess.title")}</b>
          <p>{t("clip.guess.body")}</p>
        </div>
      )}
      <div className="clip-film film-room">
        <div className="film-frame clip-frame">
          <video
            key={step.id}
            ref={video}
            src={`${api}${step.video}`}
            poster={`${api}${step.poster}`}
            muted
            playsInline
            autoPlay={playing}
            controls={false}
            onPlay={() => setPlaying(true)}
            onTimeUpdate={(e) => {
              const v = e.currentTarget;
              setProgress(v.currentTime / (v.duration || step.seconds));
              if (step.pause_at != null && !held.current && v.currentTime >= step.pause_at) {
                held.current = true;
                v.pause();
                setReading(true);
              }
            }}
            onEnded={() => {
              if (n < steps.length - 1) goTo(n + 1);
              else { setPlaying(false); setDone(true); }
            }}
          />
          {!reading && (
            <button type="button" className="film-hit" aria-label={t("clip.toggle")} onClick={toggle}>
              {stopped && <span className="film-bigplay" aria-hidden>{done ? <IconAgain size={30} /> : <IconPlay size={30} />}</span>}
            </button>
          )}
        </div>

        {/* the transport: restart this moment, play/pause, and where we are in the step */}
        <div className="clip-transport">
          <button type="button" className="film-ctl rc-press" aria-label={t("clip.restart")} title={t("clip.restart")} onClick={() => goTo(n)}>
            <IconAgain size={16} />
          </button>
          <button type="button" className="clip-playbtn rc-press" aria-label={stopped || reading ? t("clip.play") : t("clip.pause")} onClick={toggle}>
            {done ? <IconAgain size={18} /> : stopped || reading ? <IconPlay size={18} /> : <IconPause size={18} />}
          </button>
          <span className="clip-scrub" aria-hidden><i style={{ transform: `scaleX(${Math.min(1, progress)})` }} /></span>
          <span className="clip-count tabular-nums">{String(n + 1).padStart(2, "0")} / {String(steps.length).padStart(2, "0")}</span>
        </div>

        <section aria-live="polite" className="film-caption is-below">
          <div className="film-caption-inner">
            <div className="film-caption-head">
              <p className="film-caption-k">{String(n + 1).padStart(2, "0")} · {step.kind === "move" ? t("clip.film.k") : t("clip.film.share", { p: step.share ?? 0 })}</p>
              <h2 className="film-caption-title font-display">{title(step)}</h2>
            </div>
            <div className="film-caption-text">
              <p className="film-caption-body">{step.kind === "move" ? t("clip.film.moveBody", { n: calls.length }) : step.text}</p>
              <div className="film-caption-foot">
                <p className="film-legend" aria-hidden>
                  <span><i className="is-fault" />{t("clip.legend.fault")}</span>
                  <span><i className="is-runner" />{t("clip.legend.runner")}</span>
                  <span><i className="is-should" />{t("clip.legend.should")}</span>
                </p>
                {reading && (
                  <button type="button" onClick={resume} className="film-continue rc-press">{t("clip.cont")}</button>
                )}
              </div>
            </div>
          </div>
        </section>
        <ol className="clip-steps" aria-label={t("clip.stepsLabel")}>
          {steps.map((s, i) => (
            <li key={s.id}>
              <button type="button" aria-current={i === n ? "step" : undefined} onClick={() => goTo(i)} className="rc-press"
                title={i === n ? t("clip.restart") : undefined}>
                <b className="tabular-nums">{String(i + 1).padStart(2, "0")}</b>
                <span>{label(s)}</span>
                {i === n && <IconAgain size={12} />}
              </button>
            </li>
          ))}
        </ol>
      </div>

      <div className="mt-8 grid gap-6 lg:grid-cols-[1fr_1fr]">
        <div className="clip-how">
          <h2 className="font-display text-[18px] font-bold text-chalk">{t("clip.result.calls")}</h2>
          {calls.length === 0 ? (
            <p className="mt-2 text-[15px] text-chalk-dim">{t("clip.result.none")}</p>
          ) : (
            <ul className="film-shares mt-4">
              {calls.map((c) => {
                const at = stepOfCall(c);
                const words = <>#{c.who}<em>{t(`clip.kindShort.${c.kind}`)} · #{c.runner}{(c.angles_seen ?? 1) > 1 && ` · ${t("clip.result.seen", { n: c.angles_seen })}`}</em></>;
                return (
                  <li key={`${c.kind}-${c.who}-${c.runner}`} className={at >= 0 && at === n ? "is-on" : ""}>
                    {at >= 0 ? (
                      <button type="button" className="film-share-name film-share-link rc-press" title={t("clip.seeMistake", { who: `#${c.who}` })} onClick={() => goTo(at)}>
                        {words}
                      </button>
                    ) : (
                      <span className="film-share-name">{words}</span>
                    )}
                    <span className="film-share-bar"><i className="is-est" style={{ width: `${c.share}%` }} /></span>
                    <b className="tabular-nums">{c.share}%</b>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="clip-small mt-4">{t("clip.result.est")}</p>
        </div>
        <div className="clip-how">
          <h2 className="font-display text-[18px] font-bold text-chalk">{t("clip.result.read")}</h2>
          <ul className="clip-facts">
            <li>{t("clip.result.placed", { a: result.placed, b: result.samples })}</li>
            <li>{t("clip.result.tracks", { n: result.tracks })}</li>
            {result.angles && <li>{t("clip.result.angles", { n: result.angles.length, m: result.angles_all ?? result.angles.length })}</li>}
            {Object.entries(result.how).filter(([k]) => k !== "angles").map(([k, h]) => <li key={k}>{h}</li>)}
            <li>{t("clip.result.took", { s: result.took_s })}</li>
          </ul>
          <p className="clip-small mt-4">{t("clip.result.ids")}</p>
        </div>
      </div>
      <button type="button" className="clip-btn mt-8 rc-press" onClick={onAgain}>{t("clip.again")}</button>
    </section>
  );
}
