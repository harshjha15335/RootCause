import { useQueries, useQuery } from "@tanstack/react-query";
import { LayoutGroup } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Analysis } from "../api/analysis";
import { DEMO_MATCHES } from "../api/rest";
import type { Evidence, RecordedReplay } from "../api/types";
import { DepthSwitch } from "../components/DepthSwitch";
import { registerAutopsyWords } from "../lab/autopsy/i18n";
import { buildAutopsy, findGoal, goalsOf, prevented, type Autopsy as Data, type GoalRef, type StacksDossier, type Traced } from "../lab/autopsy/model";
import { betterLine, broadcastScript, byKind, fixLine, fixRow, honestLines, isEstimate, isSetPiece, mistakeTitleKey, shareLine, verdictTitleKey, verdictVars, whoOf, why1Key } from "../lab/autopsy/script";
import { clock, createStage, hasSavedView, slowAt, stepsOf, trialRows, type AutopsyStage, type Step } from "../lab/autopsy/stadium";
import "../lab/autopsy/autopsy.css";
import { useLab } from "../lab/data";
import { goalType } from "../lab/autopsy/motion";
import { quality } from "../lib/device";
import { go, goalParam, pageHref } from "../lib/nav";
import { useFullTime } from "../store/selectors";
import { useUi } from "../store/uiStore";
import { FilmRoom, type Film } from "../lab/film/FilmRoom";

registerAutopsyWords();

const getJson = async <T,>(url: string): Promise<T> => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} returned ${r.status}`);
  return r.json();
};
const surname = (name: string) => name.split(" ").slice(-1)[0];
/** a kit colour is drawn into a style: only a plain hex colour gets through */
const safeColour = (c: string) => (/^#[0-9a-f]{3,8}$/i.test(c) ? c : "#888");
/** who won the penalty: the man fouled, by name. A substitute plays in a starter's tracking slot,
 * so an honest answer's own record names him; a traced foul names the man it replayed. */
const fouledOf = (a: Data) => {
  const traced = a.kind === "traced" ? a.mistakes.find((m) => m.x.kind === "foul")?.x.runner : undefined;
  return traced != null ? a.lab.names[traced] : a.chance?.honest?.penalty?.on ?? a.lab.names[a.scorer];
};

/**
 * Goal Autopsy: one goal, taken apart in a floodlit 3D stadium. The goal, the move against the
 * back line, each mistake with where he should have been, the suspects' fixed runs,
 * 200 replays each, the verdict, the fix and how the engine decides. A goal the Debugger finds no
 * defender at fault for gets an honest football answer.
 */
export function Autopsy() {
  const { t } = useTranslation();
  const [pick, setPick] = useState<string | null>(() => goalParam());
  const lab = useLab();
  const full = useFullTime();
  const id = lab.data?.id;
  const replays = useQuery({
    queryKey: ["replays", id],
    enabled: !!id,
    staleTime: Infinity,
    queryFn: () => getJson<Record<string, Record<string, RecordedReplay>>>(`${import.meta.env.BASE_URL}showcase/${id}/replays.json`),
  });
  const analyses = useQueries({
    queries: DEMO_MATCHES.map((m) => ({
      queryKey: ["analysis", m],
      staleTime: Infinity,
      queryFn: () => getJson<Analysis>(`${import.meta.env.BASE_URL}showcase/${m}/analysis.json`),
    })),
  });
  // the Match page's export carries the pre-match dossier; without it the autopsy derives its own
  const stacks = useQuery({
    queryKey: ["stacks", id],
    enabled: !!id,
    staleTime: Infinity,
    queryFn: () => getJson<{ dossier?: StacksDossier }>(`${import.meta.env.BASE_URL}showcase/${id}/stacks.json`).catch((): { dossier?: StacksDossier } => ({})),
  });
  const ready = !!lab.data && !!replays.data && analyses.every((q) => q.data) && !full.loading && !stacks.isPending;
  // film/index.json lists the goals whose film is finished: the page offers only those, so a goal
  // still being worked on stays off the site until its film is added there. No list: every goal.
  const filmed = useQuery({
    queryKey: ["films", id],
    enabled: !!id,
    staleTime: Infinity,
    queryFn: () => fetch(`${import.meta.env.BASE_URL}showcase/${id}/film/index.json`).then((r) => (r.ok ? r.json() as Promise<string[]> : null)).catch(() => null),
  });
  const goals = useMemo(() => {
    if (!ready || filmed.isPending) return [];
    const all = goalsOf(lab.data!, full.traces);
    const only = filmed.data ? all.filter((g) => filmed.data!.includes(g.id)) : [];
    return only.length ? only : all;
  }, [ready, lab.data, full.traces, filmed.isPending, filmed.data]);
  // the goal asked for in the link, else the first traced goal, else the first goal
  const goal = useMemo(() => {
    if (!goals.length) return null;
    if (pick) return findGoal(goals, pick, id);
    return goals.find((g) => g.traced) ?? goals[0];
  }, [goals, pick, id]);

  const data = useMemo(() => {
    if (!ready || !goal) return null;
    const all = Object.fromEntries(DEMO_MATCHES.map((m, k) => [m, analyses[k].data!]));
    const ev = full.traces.find((e: Evidence) => e.goal_id === goal.id) ?? null;
    return buildAutopsy(lab.data!, goal, ev, replays.data![goal.id] ?? {}, all, stacks.data?.dossier ?? null);
  }, [ready, goal, full.traces, lab.data, replays.data, stacks.data]);
  // a goal with a film (tools/film.py) opens on its footage; the 3D model is one switch away
  const film = useQuery({
    queryKey: ["film", id, goal?.id],
    enabled: !!id && !!goal,
    staleTime: Infinity,
    queryFn: () => fetch(`${import.meta.env.BASE_URL}showcase/${id}/film/${goal!.id}/film.json`).then((r) => (r.ok ? r.json() as Promise<Film> : null)).catch(() => null),
  });
  const [mode, setMode] = useState<"film" | "model">("film");
  const failed = lab.error || replays.error || analyses.some((q) => q.error) || full.error;
  const choose = (g: GoalRef) => {
    setPick(g.id);
    history.replaceState(null, "", pageHref("autopsy", { goal: g.id }));
  };

  return (
    <section className="autopsy-room relative h-[calc(100dvh-var(--header-h))] min-h-[560px] w-full overflow-hidden bg-[#04060f]">
      {failed ? (
        <p className="grid h-full place-items-center px-6 text-center text-[17px] text-chalk-dim">{t("autopsy.failed")}</p>
      ) : !ready || filmed.isPending ? (
        <div role="status" className="autopsy-fade grid h-full place-items-center px-6">
          <div className="autopsy-loader">
            <span aria-hidden className="autopsy-loader-ring" />
            <p>{t("autopsy.loading")}</p>
          </div>
        </div>
      ) : pick && !goal ? (
        <div className="grid h-full place-items-center px-6 text-center">
          <div className="autopsy-loader">
            <span className="autopsy-kicker">404</span>
            <p className="!text-[17px] !font-semibold !text-chalk">{t("autopsy.notFound", { id: pick })}</p>
            <button
              type="button"
              onClick={() => {
                setPick(null);
                history.replaceState(null, "", pageHref("autopsy"));
              }}
              className="autopsy-ghost rc-press"
            >
              {t("autopsy.backToAll")}
              <span aria-hidden><svg width="12" height="12" viewBox="0 0 16 16"><path d="M5 11 11 5M6 5h5v5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg></span>
            </button>
          </div>
        </div>
      ) : !data ? (
        <p className="grid h-full place-items-center px-6 text-center text-[17px] text-chalk-dim">{t("autopsy.noGoals")}</p>
      ) : (
        film.data && mode === "film" ? (
          <FilmRoom
            key={data.id}
            film={film.data}
            base={`${import.meta.env.BASE_URL}showcase/${id}/`}
            current={data.id}
            chips={goals.map((g) => ({ id: g.id, clock: clock(lab.data!, g.s), name: surname(lab.data!.names[g.scorer]), traced: g.traced }))}
            onGoal={(gid) => { const g = goals.find((x) => x.id === gid); if (g) choose(g); }}
            onModel={() => setMode("model")}
            matchLine={t("autopsy.matchLine", { home: lab.data!.clubs[0].name, away: lab.data!.clubs[1].name })}
          />
        ) : (
          <Theatre key={data.id} a={data} goals={goals} onGoal={choose} onFilm={film.data ? () => setMode("film") : undefined} />
        )
      )}
    </section>
  );
}

function Theatre({ a, goals, onGoal, onFilm }: { a: Data; goals: GoalRef[]; onGoal: (g: GoalRef) => void; onFilm?: () => void }) {
  const { t, i18n } = useTranslation();
  const reduced = useUi((s) => s.reducedMotion) || quality.reducedMotion;
  const expert = useUi((s) => s.depth) === "expert";
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hoverRef = useRef<HTMLDivElement>(null);
  const stage = useRef<AutopsyStage | null>(null);
  const steps = useMemo(() => stepsOf(a), [a]);
  const dev = import.meta.env.DEV ? new URLSearchParams(location.search) : null;
  const [n, setN] = useState(() => Math.min(Number(dev?.get("step") ?? 0), steps.length - 1));
  const [playing, setPlaying] = useState(() => !reduced && !dev?.has("hold"));
  // the viewer turned the camera: their angle holds across steps until they reset it
  const [ownView, setOwnView] = useState(hasSavedView);
  const explicitPlay = useRef(false);
  const [glFailed, setGlFailed] = useState(false);
  const [engine, setEngine] = useState(false);
  // a first guess from the window, so the first paint already puts the copy where it belongs
  const [wide, setWide] = useState(() => typeof window === "undefined" || window.innerWidth >= 900);
  // the stage stacks its side-by-side pitches below this width (stadium.ts)
  const [stacked, setStacked] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const { lab } = a;
  const say = useCallback((k: string, v?: Record<string, string | number>) => t(`autopsy.${k}`, v), [t]);
  // the goal chips fade at an edge with more chips beyond it; the open goal is scrolled into view
  const chipsRef = useRef<HTMLDivElement>(null);
  const edges = useCallback(() => {
    const el = chipsRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    el.dataset.fade = left && right ? "both" : left ? "left" : right ? "right" : "";
  }, []);
  useEffect(() => {
    const el = chipsRef.current;
    if (!el) return;
    const on = el.querySelector<HTMLElement>("[aria-pressed=true]");
    if (on) el.scrollLeft = Math.max(0, on.offsetLeft - el.clientWidth / 2 + on.offsetWidth / 2);
    edges();
    const ro = new ResizeObserver(edges);
    ro.observe(el);
    return () => ro.disconnect();
  }, [a, edges]);

  useEffect(() => {
    const canvas = canvasRef.current!, box = boxRef.current!;
    let s: AutopsyStage;
    try {
      s = createStage(canvas, a, {
        reduced,
        phone: quality.phone,
        dpr: quality.dpr,
        say,
        still: !!dev?.has("hold"),
        onView: setOwnView,
        mid: dev?.has("mid") ? { from: Number(dev.get("from") ?? n - 1), t: Number(dev.get("mid")) } : undefined,
        onHover: (who, x, y) => {
          const el = hoverRef.current;
          if (!el) return;
          el.hidden = !who;
          if (!who) return;
          el.style.left = `${x}px`;
          el.style.top = `${y}px`;
          // built from text nodes, never markup: names may one day come from an upload or an API
          const dot = document.createElement("i");
          dot.style.background = safeColour(who.kit);
          const small = document.createElement("small");
          small.textContent = who.sub;
          el.replaceChildren(dot, document.createTextNode(who.title), small);
        },
      });
    } catch {
      setGlFailed(true);
      return;
    }
    stage.current = s;
    const size = () => {
      const r = box.getBoundingClientRect();
      const w = r.width >= 900;
      setWide(w);
      setStacked(r.width < 720 || r.width / r.height < 0.9);
      // the copy sits in a left column on wide screens and along the bottom on narrow ones
      s.resize(r.width, r.height, w ? { left: 452, top: 96, bottom: 72 } : { left: 0, top: 108, bottom: Math.round(r.height * 0.4) + 64 });
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(box);
    const hold = dev?.has("hold") ? Number(dev.get("hold")) : undefined;
    s.show(n, hold ?? 0);
    s.setPlaying(playing && hold == null);
    return () => {
      ro.disconnect();
      s.dispose();
      stage.current = null;
    };
    // the stage is rebuilt for a new goal or language only; steps and play state are pushed to it below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a, say, reduced]);

  // manual steps (Back, Next, the rail, the arrow keys) keep the play state: a paused autopsy
  // stays paused on the step chosen, so a verdict can be read without it moving on
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const goTo = useCallback((i: number, play?: boolean) => {
    const k = Math.max(0, Math.min(steps.length - 1, i));
    setN(k);
    setElapsed(0);
    stage.current?.show(k);
    const p = (play ?? playingRef.current) && (!reduced || explicitPlay.current);
    setPlaying(p);
    stage.current?.setPlaying(p);
  }, [steps.length, reduced]);

  // the clock: advance through the steps while playing, stop after the verdict
  useEffect(() => {
    let raf = 0, lastPush = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const s = stage.current;
      if (!s) return;
      const tt = s.time();
      if (now - lastPush > 120) { setElapsed(tt); lastPush = now; }
      if (!playing || tt < steps[n].dur - 0.01) return;
      if (n < steps.length - 1) goTo(n + 1, true);
      else { setPlaying(false); s.setPlaying(false); }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [n, playing, steps, goTo]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select, [role=radiogroup]")) return;
      if (e.key === "ArrowRight") goTo(n + 1);
      else if (e.key === "ArrowLeft") goTo(n - 1);
      else if (e.key === " " && !(e.target as HTMLElement).closest("button")) {
        e.preventDefault();
        toggle();
      } else if (e.key === "Escape") setEngine(false);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  });

  const done = n === steps.length - 1 && !playing && elapsed >= steps[n].dur - 0.05;
  function toggle() {
    if (done) return goTo(0, true);
    const p = !playing;
    if (p) explicitPlay.current = true;
    setPlaying(p);
    stage.current?.setPlaying(p);
  }

  const download = () => {
    const text = broadcastScript(a, i18n.getFixedT(i18n.language));
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const el = document.createElement("a");
    el.href = url;
    el.download = t("autopsy.script.file", { id: a.id });
    el.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const st = steps[n];
  const total = steps.reduce((x, s) => x + s.dur, 0);
  const before = steps.slice(0, n).reduce((x, s) => x + s.dur, 0);
  const [home, away] = [lab.clubs[0].name, lab.clubs[1].name];
  const rail: { key: string; label: string; from: number; to: number }[] = [];
  steps.forEach((s, i) => {
    const key = s.beat === "mistake" ? "mistakes" : s.beat;
    const last = rail[rail.length - 1];
    if (last && last.key === key) last.to = i;
    else rail.push({ key, label: t(`autopsy.beat.${key}`), from: i, to: i });
  });

  return (
    <div ref={boxRef} className="absolute inset-0 select-none">
      {/* Keep the canvas attached across beats; replacing it stranded the renderer
          on a detached canvas when reduced-motion users pressed Play. */}
      <canvas ref={canvasRef} role="img" aria-label={t("autopsy.stageLabel")} className={`absolute inset-0 block h-full w-full ${reduced ? "autopsy-fade" : ""}`} />
      <div ref={hoverRef} hidden className="autopsy-hover" />
      {glFailed && <p className="absolute inset-0 grid place-items-center px-6 text-center text-[16px] text-chalk-dim">{t("autopsy.noGl")}</p>}

      {/* top: which meeting and goal, the depth switch, play. The bar lets the pitch take the pointer
          wherever it has nothing of its own, so the stadium can be turned from right under it */}
      <header className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-3 bg-gradient-to-b from-[#04060f]/85 via-[#04060f]/35 to-transparent px-4 pb-12 pt-3 sm:px-6 sm:pt-4">
        <div className="pointer-events-auto min-w-0">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="autopsy-eyebrow"><i aria-hidden />{t("autopsy.eyebrow")}</span>
            {/* on a phone the goal card's scoreboard names the two clubs; the line would only be cut short */}
            <p className="hidden truncate text-[13px] font-medium text-chalk-dim sm:block">{t("autopsy.matchLine", { home, away, n: a.dossier.meeting })}</p>
          </div>
          {goals.length > 1 && (
            <div ref={chipsRef} onScroll={edges} onWheel={(e) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY; }} role="group" aria-label={t("autopsy.goalsLabel")} className="autopsy-chips -mx-1 mt-2.5 flex max-w-[calc(100vw-32px)] gap-1.5 overflow-x-auto px-1 py-0.5 sm:max-w-[calc(100vw-320px)]">
              {goals.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  aria-pressed={g.id === a.id}
                  onClick={() => g.id !== a.id && onGoal(g)}
                  aria-label={t("autopsy.goalChip", { clock: clock(lab, g.s), name: surname(lab.names[g.scorer]) })}
                  className="autopsy-chip rc-press"
                >
                  <i aria-hidden className={g.traced ? "is-traced" : ""} />
                  <span className="tabular-nums">{clock(lab, g.s)}</span>
                  <span className="font-semibold">{surname(lab.names[g.scorer])}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="pointer-events-auto flex shrink-0 items-center gap-2">
          {/* one depth switch at a time (here on wide screens, in the card otherwise): two would share
              one animated pill, which then hung in mid-air between them */}
          {wide && <LayoutGroup id="autopsy-depth-bar"><DepthSwitch className="autopsy-depth bg-[#070a1d]/55 backdrop-blur-xl" /></LayoutGroup>}
          {onFilm && (
            <div role="radiogroup" className="film-mode">
              <button type="button" role="radio" aria-checked="false" title={t("film.filmHint")} onClick={onFilm}>{t("film.film")}</button>
              <button type="button" role="radio" aria-checked="true" title={t("film.modelHint")}>{t("film.model")}</button>
            </div>
          )}
          {ownView && (
            <button type="button" onClick={() => stage.current?.resetView()} className="autopsy-play rc-press" title={t("autopsy.resetViewHint")}>
              <span>{t("autopsy.resetView")}</span>
            </button>
          )}
          <button type="button" onClick={toggle} className="autopsy-play group rc-press">
            <span>{done ? t("autopsy.again") : playing ? t("autopsy.pause") : t("autopsy.play")}</span>
            <span aria-hidden className="autopsy-play-icon">
              {done ? (
                <svg width="13" height="13" viewBox="0 0 16 16"><path d="M3.5 8a4.5 4.5 0 1 0 1.4-3.3M3.5 2.8v2.6h2.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
              ) : playing ? (
                <svg width="12" height="12" viewBox="0 0 16 16"><rect x="3.5" y="3" width="3" height="10" rx="1" fill="currentColor" /><rect x="9.5" y="3" width="3" height="10" rx="1" fill="currentColor" /></svg>
              ) : (
                <svg width="12" height="12" viewBox="0 0 16 16"><path d="M5 3.2v9.6a.6.6 0 0 0 .9.5l7.6-4.8a.6.6 0 0 0 0-1L5.9 2.7a.6.6 0 0 0-.9.5Z" fill="currentColor" /></svg>
              )}
            </span>
          </button>
        </div>
      </header>

      {/* the copy for this step: a glass plate in a hairline tray */}
      <article
        key={`${n}-${expert}`}
        aria-live="polite"
        className={`autopsy-card absolute flex flex-col ${wide ? "bottom-[92px] left-6 max-h-[calc(100%-212px)] w-[428px]" : "bottom-[76px] left-3 right-3 max-h-[42%]"}`}
      >
        <div className="autopsy-shell flex min-h-0 flex-col">
          <div className={`autopsy-core relative min-h-0 overflow-y-auto ${wide ? "px-6 pb-5 pt-5" : "px-4 pb-4 pt-3.5"}`}>
            <span aria-hidden className="autopsy-count">{String(n + 1).padStart(2, "0")}<b>/</b>{String(steps.length).padStart(2, "0")}</span>
            <Copy a={a} st={st} t={t} expert={expert} elapsed={reduced ? 1e3 : elapsed} download={download} openEngine={() => setEngine(true)} wide={wide} stacked={stacked} />
            <p className="mt-4 flex gap-2 border-t border-white/[0.08] pt-3 text-[11.5px] leading-relaxed text-chalk-faint">
              <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden className="mt-[2px] shrink-0 opacity-70"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.1" /><path d="M8 7.2v4M8 4.6v.1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
              <span>{t(st.beat === "goal" ? "autopsy.reconstruction" : "autopsy.contextMotion")}</span>
            </p>
            {!wide && <LayoutGroup id="autopsy-depth-card"><DepthSwitch className="mt-3" /></LayoutGroup>}
          </div>
        </div>
      </article>

      {/* the rail: one segment per beat, filled as it plays, in a glass dock */}
      <nav aria-label={t("autopsy.beats")} className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-b from-transparent to-[#04060f]/80 px-3 pb-3 pt-6 sm:px-6 sm:pb-4">
        <div className="autopsy-dock pointer-events-auto flex items-center gap-2 sm:gap-3">
          <button type="button" onClick={() => goTo(n - 1)} disabled={n === 0} aria-label={t("autopsy.back")} className="autopsy-step rc-press">
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          <ol className="flex min-w-0 flex-1 gap-1.5 sm:gap-2">
            {rail.map((r) => {
              const a0 = steps.slice(0, r.from).reduce((x, s) => x + s.dur, 0);
              const len = steps.slice(r.from, r.to + 1).reduce((x, s) => x + s.dur, 0);
              const fillK = Math.max(0, Math.min(1, (before + elapsed - a0) / len));
              const here = n >= r.from && n <= r.to;
              const lime = r.key === "verdict" || r.key === "mistakes";
              return (
                <li key={r.key} className="min-w-0" style={{ flex: `${Math.max(len, total * 0.08)} 1 0` }}>
                  <button
                    type="button"
                    onClick={() => goTo(r.from)}
                    aria-label={r.label}
                    aria-current={here ? "step" : undefined}
                    className={`autopsy-seg ${here ? "is-here" : fillK >= 1 ? "is-done" : ""}`}
                  >
                    {/* labels where they fit whole; narrower, the segments speak for themselves */}
                    <span className="hidden truncate lg:block">{r.label}</span>
                    <span className="autopsy-track">
                      <i className={lime ? "is-lime" : ""} style={{ transform: `scaleX(${fillK})` }} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          <button type="button" onClick={() => goTo(n + 1)} disabled={n === steps.length - 1} aria-label={t("autopsy.next")} className="autopsy-step rc-press">
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden><path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </div>
      </nav>

      {engine && <EngineDiagram t={t} close={() => setEngine(false)} />}
    </div>
  );
}

type T = ReturnType<typeof useTranslation>["t"];

function Copy({ a, st, t, expert, elapsed, download, openEngine, wide, stacked }: { a: Data; st: Step; t: T; expert: boolean; elapsed: number; download: () => void; openEngine: () => void; wide: boolean; stacked: boolean }) {
  const { lab } = a;
  const [home, away] = [lab.clubs[0].name, lab.clubs[1].name];
  const Kicker = ({ children }: { children: React.ReactNode }) => <p className="autopsy-kicker">{children}</p>;
  const Title = ({ children }: { children: React.ReactNode }) => (
    <h2 className={`mt-3 text-balance font-display font-black leading-[1.02] tracking-display [font-stretch:118%] ${wide ? "text-[29px]" : "text-[22px]"}`}>{children}</h2>
  );
  const Line = ({ children, dim }: { children: React.ReactNode; dim?: boolean }) => <p className={`mt-2.5 text-[15px] leading-[1.5] ${dim ? "text-chalk-faint" : "text-chalk-dim"}`}>{children}</p>;

  if (st.beat === "goal") {
    return (
      <>
        <div className="flex items-center gap-2">
          <Kicker>{t("autopsy.goal.k")}</Kicker>
          {elapsed >= slowAt(a) && <span className="autopsy-fade rounded-full border border-[#c6ff4d]/50 px-2 py-0.5 text-[11px] font-semibold text-[#c6ff4d]">{t("autopsy.goal.slow")}</span>}
        </div>
        {/* a penalty's replay ends at the foul: it is titled by the foul, and the kick is told after */}
        <Title>{a.endS < a.goalS
          ? t("autopsy.goal.titlePenalty", { clock: clock(lab, a.endS), fouled: fouledOf(a) })
          : t("autopsy.goal.title", { clock: clock(lab, a.goalS), scorer: lab.names[a.scorer] })}</Title>
        <p className="autopsy-type" data-testid="goal-type">
          {t(`autopsy.goalTypes.${goalType(a.chance?.honest?.kind)}`)}
        </p>
        {/* the score after the goal, as a small scoreboard: each side in its kit colour */}
        <p className="autopsy-score" aria-label={t("autopsy.goal.score", { home, away, h: a.score[0], a: a.score[1] })}>
          <span><i aria-hidden style={{ background: lab.clubs[0].kit_primary }} />{home}</span>
          <b className="tabular-nums">{a.score[0]}<em>–</em>{a.score[1]}</b>
          <span>{away}<i aria-hidden style={{ background: lab.clubs[1].kit_primary }} /></span>
        </p>
        {a.endS < a.goalS
          ? <Line>{t("autopsy.goal.penalty", { goal: clock(lab, a.goalS), scorer: lab.names[a.scorer] })}</Line>
          : a.kind === "traced" && <Line>{t("autopsy.goal.traced", { s: Math.round(a.goalS - a.j.culprit.second), count: Math.round(a.goalS - a.j.culprit.second) })}</Line>}
        {expert && a.chance && <Line dim>{`${a.chance.xg.toFixed(2)} xG · ${a.chance.distance_m.toFixed(1)} m`}</Line>}
      </>
    );
  }
  if (st.beat === "move") {
    const pen = a.chance?.honest?.penalty;
    const v = { att: lab.clubs[a.att].name, def: lab.clubs[a.def].name, by: pen?.by ?? "", on: pen?.on ?? "" };
    return (
      <>
        <Kicker>{t("autopsy.move.k")}</Kicker>
        <Title>{t("autopsy.move.title")}</Title>
        <Line>{t(a.endS < a.goalS ? "autopsy.move.bodyPenalty" : isSetPiece(a) ? "autopsy.move.bodySetPiece" : a.kind === "traced" ? "autopsy.move.body" : "autopsy.move.bodyHonest", v)}</Line>
      </>
    );
  }
  if (st.beat === "runs" && a.kind === "traced") {
    // the two pitches stand side by side, or one above the other on a phone
    const where = stacked ? { first: t("autopsy.runs.top"), second: t("autopsy.runs.bottom") } : { first: t("autopsy.runs.left"), second: t("autopsy.runs.right") };
    return (
      <>
        <Kicker>{t("autopsy.runs.k")}</Kicker>
        <Title>{t("autopsy.runs.title")}</Title>
        <Line>{t(byKind(a.j.culprit, "autopsy.runs.body"), { name: surname(lab.names[a.j.culprit.player]), ...whoOf(a, a.j.culprit), ...where })}</Line>
      </>
    );
  }
  if (st.beat === "fix" && a.kind === "traced") {
    const v = verdictVars(a), c = a.j.culprit;
    return (
      <>
        <Kicker>{t("autopsy.fix.k")}</Kicker>
        <Title>{t("autopsy.fix.title")}</Title>
        {/* what the fix does: the replay shown, then how often the goal still comes */}
        <Line>{fixLine(a, t)}</Line>
        {c.offside && <Line dim>{t(byKind(c, "autopsy.verdict.why2Count"), v)}</Line>}
        <AllFixes a={a} t={t} />
      </>
    );
  }
  if (st.beat === "engine" && a.kind === "traced") {
    return (
      <>
        <Kicker>{t("autopsy.engine.k")}</Kicker>
        <EngineSteps t={t} />
      </>
    );
  }
  if (st.beat === "mistake" && a.kind === "traced") {
    const m = a.mistakes[st.k];
    return (
      <>
        <Kicker>{t("autopsy.mistake.k", { n: st.k + 1, of: a.mistakes.length })}</Kicker>
        <Title>{t(mistakeTitleKey(m.x), { name: lab.names[m.x.player], m: m.x.behind.toFixed(1), ...whoOf(a, m.x) })}</Title>
        <Line>{betterLine(a, st.k, t)}</Line>
        {expert && (
          <>
            <Line dim>{t(byKind(m.x, "autopsy.mistake.x"), { base: m.x.base, fixed: m.x.fixed })}</Line>
            <p className="mt-2 flex items-center gap-2 text-[12.5px] text-chalk-faint">
              <i aria-hidden className="block h-3 w-3 shrink-0 rounded-[3px] bg-[#c6ff4d]/60" />
              {t("autopsy.mistake.spaceX")}
            </p>
          </>
        )}
      </>
    );
  }
  if (st.beat === "trial" && a.kind === "traced") {
    return (
      <>
        <Kicker>{t("autopsy.trial.k")}</Kicker>
        <Title>{t("autopsy.trial.title")}</Title>
        <Trial a={a} t={t} expert={expert} elapsed={elapsed} />
        <Line dim>{t("autopsy.trial.line")}</Line>
        {a.j.culprit.base < a.j.culprit.trials && <Line dim>{t("autopsy.trial.whyBase")}</Line>}
        {trialRows(a).some(isEstimate) && <Line dim>{t("autopsy.trial.estimate")}</Line>}
      </>
    );
  }
  if (st.beat === "verdict" && a.kind === "traced") {
    const v = verdictVars(a);
    const c = a.j.culprit;
    return (
      <>
        <Kicker>{t("autopsy.verdict.k")}</Kicker>
        {/* the effect of the fix first; the share of the blame (among the fixes) second */}
        <Title>{t(verdictTitleKey(c), v)}</Title>
        <Line>{shareLine(a, t)}</Line>
        <Formula a={a} t={t} expert={expert} />
        <Line>{t(why1Key(a, c), v)}</Line>
        <Line>{t(c.offside && c.fixed === 0 ? "autopsy.verdict.why2" : byKind(c, "autopsy.verdict.why2Count"), v)}</Line>
        <Actions t={t} download={download} openEngine={openEngine} show={elapsed > 2} expert={expert} />
      </>
    );
  }
  const [title, line, x, tested] = honestLines(a, t);
  return (
    <>
      <Kicker>{t("autopsy.honest.k")}</Kicker>
      <Title>{title}</Title>
      <Line>{line}</Line>
      {tested && <Line dim>{tested}</Line>}
      {expert && x && <Line dim>{x}</Line>}
      <Actions t={t} download={download} openEngine={openEngine} show expert={expert} />
    </>
  );
}

function Actions({ t, download, openEngine, show, expert }: { t: T; download: () => void; openEngine: () => void; show: boolean; expert: boolean }) {
  return (
    <div className={`mt-4 flex flex-wrap gap-2 transition-opacity duration-500 ${show ? "opacity-100" : "pointer-events-none opacity-0"}`}>
      {expert && <button type="button" onClick={download} className="autopsy-solid rc-press">
        {t("autopsy.verdict.script")}
        <span aria-hidden><svg width="12" height="12" viewBox="0 0 16 16"><path d="M8 3v8m0 0-3.5-3.5M8 11l3.5-3.5M3.5 13.5h9" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg></span>
      </button>}
      <button type="button" onClick={openEngine} className="autopsy-ghost rc-press">
        {t("autopsy.engine.open")}
        <span aria-hidden><svg width="12" height="12" viewBox="0 0 16 16"><path d="M5 11 11 5M6 5h5v5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg></span>
      </button>
    </div>
  );
}

/** 200 replays per row as a 20 × 10 field: goals fill from the left (bright), no-goals stay hollow. */
function Trial({ a, t, expert, elapsed }: { a: Traced; t: T; expert: boolean; elapsed: number }) {
  const rows = [
    { key: "base", label: t("autopsy.trial.asPlayed"), g: a.j.culprit.base, n: a.j.culprit.trials, tone: "#f4f6ff", at: 0.4, est: false },
    // a lost duel's row is the analyst's estimate, not replays: dimmer, and marked "≈"
    ...trialRows(a).map((x, k) => ({ key: String(x.player), label: t(byKind(x, "autopsy.trial.fixed"), { name: surname(a.lab.names[x.player]) }), g: x.fixed, n: x.trials, tone: isEstimate(x) ? "rgba(198,255,77,.45)" : k === 0 ? "#c6ff4d" : "#9ecb42", at: 1.2 + 2.4 * k, est: isEstimate(x) })),
  ];
  return (
    <div className="mt-3 grid gap-2.5">
      {rows.map((r) => (
        <div key={r.key} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1">
          <p className="truncate text-[13px] font-semibold text-chalk">{r.label}</p>
          <p className="text-right text-[12.5px] tabular-nums text-chalk-faint">{r.est ? "≈" : ""}{expert ? t("autopsy.trial.count", { g: r.g, n: r.n }) : `${Math.round((100 * r.g) / r.n)}%`}</p>
          <Field g={r.g} n={r.n} tone={r.tone} k={Math.max(0, Math.min(1, (elapsed - r.at) / 1.6))} />
        </div>
      ))}
      <p className="flex gap-4 text-[12px] text-chalk-faint">
        <span className="inline-flex items-center gap-1.5"><i aria-hidden className="block h-2 w-2 rounded-full bg-chalk" />{t("autopsy.trial.goal")}</span>
        <span className="inline-flex items-center gap-1.5"><i aria-hidden className="block h-2 w-2 rounded-full border border-chalk/50" />{t("autopsy.trial.noGoal")}</span>
      </p>
    </div>
  );
}

function Field({ g, n, tone, k }: { g: number; n: number; tone: string; k: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current!;
    const dpr = Math.min(devicePixelRatio, 2), w = c.clientWidth, h = c.clientHeight;
    c.width = w * dpr;
    c.height = h * dpr;
    const x = c.getContext("2d")!;
    x.scale(dpr, dpr);
    const cols = 40, rows = Math.ceil(n / cols), step = w / cols, r = Math.min(step, h / rows) * 0.34;
    // each replay drops into place in a shuffled order: goals land on the left, misses on the right
    for (let i = 0; i < n; i++) {
      const order = (i * 97) % n;
      const land = Math.max(0, Math.min(1, k * 1.25 - (order / n) * 0.25));
      if (land <= 0) continue;
      const col = Math.floor(i / rows), row = i % rows;
      const cx = step * (col + 0.5), cy = (h / rows) * (row + 0.5) - (1 - land) * 10;
      x.globalAlpha = land;
      x.beginPath();
      x.arc(cx, cy, r, 0, Math.PI * 2);
      if (i < g) { x.fillStyle = tone; x.fill(); }
      else { x.strokeStyle = "rgba(244,246,255,.4)"; x.lineWidth = 1; x.stroke(); }
    }
  }, [g, n, tone, k]);
  return <canvas ref={ref} aria-hidden className="col-span-2 block h-[30px] w-full" />;
}

/** blame = his prevented goals ÷ all prevented goals, drawn as one bar split by who prevents them */
function Formula({ a, t, expert }: { a: Traced; t: T; expert: boolean }) {
  const parts = a.mistakes.map((m) => m.x).filter((x) => prevented(x) > 0).sort((p, q) => prevented(q) - prevented(p));
  const v = verdictVars(a);
  const [on, setOn] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => requestAnimationFrame(() => setOn(true)));
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <figure className="mt-3">
      <figcaption className="text-[12.5px] text-chalk-faint">{t("autopsy.verdict.formula")}</figcaption>
      <div className="mt-1.5 flex h-3 overflow-hidden rounded-full bg-white/10">
        {parts.map((x) => (
          <i key={x.player} className={`autopsy-bar block h-full ${x === a.j.culprit ? "bg-[#c6ff4d]" : "bg-chalk/45"} ${isEstimate(x) ? "autopsy-est" : ""}`} style={{ width: on ? `${(100 * prevented(x)) / a.total}%` : "0%" }} />
        ))}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 text-[12.5px] text-chalk-dim">
        {parts.map((x) => (
          <span key={x.player} className={x === a.j.culprit ? "font-semibold text-[#c6ff4d]" : ""}>
            {expert ? t("autopsy.verdict.prevented", { name: surname(a.lab.names[x.player]), n: prevented(x) }) : `${surname(a.lab.names[x.player])} ${Math.round(x.blame)}%`}{isEstimate(x) ? " *" : ""}
          </span>
        ))}
        {expert && <span className="tabular-nums text-chalk-faint">{t("autopsy.verdict.formulaX", v)}</span>}
      </div>
      {parts.some(isEstimate) && <p className="mt-1.5 text-[12px] leading-snug text-chalk-faint">* {t("autopsy.verdict.estimateNote")}</p>}
    </figure>
  );
}

/** a goal with more than one mistake: each one's fix, its share of the blame and what it does to the
 * 200 replays, biggest first */
function AllFixes({ a, t }: { a: Traced; t: T }) {
  const all = a.mistakes.map((m) => m.x).filter((x) => prevented(x) > 0).sort((p, q) => prevented(q) - prevented(p));
  if (all.length < 2) return null;
  return (
    <div className="mt-3">
      <p className="text-[12.5px] text-chalk-faint">{t("autopsy.fix.all")}</p>
      <ul className="mt-1.5 space-y-1 text-[13.5px] leading-snug text-chalk-dim">
        {all.map((x) => (
          <li key={x.player} className={x === a.j.culprit ? "text-[#c6ff4d]" : ""}>
            {fixRow(a, x, t)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** the engine's five steps, as a short list in the card */
function EngineSteps({ t }: { t: T }) {
  const steps = t("autopsy.engine.steps", { returnObjects: true }) as [string, string][];
  return (
    <>
      <h2 className="mt-1.5 text-balance font-display text-[24px] font-black leading-[1.02] tracking-display [font-stretch:118%] sm:text-[28px]">{t("autopsy.engine.title")}</h2>
      <ol className="mt-3 grid gap-2">
        {steps.map(([k, line], i) => (
          <li key={k} className="grid grid-cols-[22px_1fr] gap-2 text-[14px] leading-snug">
            <span className="font-bold text-[#c6ff4d]">{i + 1}</span>
            <span><b className="text-chalk">{k}.</b> <span className="text-chalk-dim">{line}</span></span>
          </li>
        ))}
      </ol>
      <button type="button" onClick={() => go("story")} className="mt-3 text-[14px] font-semibold text-[#c6ff4d] underline underline-offset-4">{t("autopsy.engine.story")}</button>
    </>
  );
}

function EngineDiagram({ t, close }: { t: T; close: () => void }) {
  const steps = t("autopsy.engine.steps", { returnObjects: true }) as [string, string][];
  const icons = [
    <g key="0"><rect x="6" y="20" width="36" height="14" rx="2" fill="none" stroke="currentColor" opacity=".5" /><rect x="6" y="10" width="36" height="14" rx="2" fill="none" stroke="#c6ff4d" /><circle cx="28" cy="17" r="3" fill="#c6ff4d" /></g>,
    <g key="1"><circle cx="16" cy="24" r="4" fill="none" stroke="currentColor" strokeDasharray="2 2" /><circle cx="32" cy="24" r="4" fill="#c6ff4d" /><path d="M20 24h8" stroke="#c6ff4d" strokeDasharray="2 2" /></g>,
    <g key="2">{Array.from({ length: 24 }, (_, i) => <circle key={i} cx={8 + (i % 8) * 4.6} cy={14 + Math.floor(i / 8) * 7} r="1.6" fill="currentColor" opacity={0.35 + (i % 3) * 0.25} />)}</g>,
    <g key="3"><rect x="8" y="12" width="30" height="7" rx="3.5" fill="currentColor" opacity=".7" /><rect x="8" y="26" width="4" height="7" rx="3.5" fill="#c6ff4d" /></g>,
    <g key="4"><circle cx="24" cy="22" r="11" fill="none" stroke="currentColor" opacity=".35" strokeWidth="5" /><path d="M24 11a11 11 0 1 1-10.5 14.3" fill="none" stroke="#c6ff4d" strokeWidth="5" /></g>,
  ];
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="engine-h" className="autopsy-fade absolute inset-0 z-20 grid place-items-center bg-[#04060f]/75 p-4 backdrop-blur-md" onClick={close}>
      <div className="autopsy-shell autopsy-card w-full max-w-[900px]" onClick={(e) => e.stopPropagation()}>
      <div className="autopsy-core p-5 sm:p-7">
        <div className="flex items-center justify-between gap-4">
          <h2 id="engine-h" className="font-display text-[24px] font-black [font-stretch:118%] sm:text-[30px]">{t("autopsy.engine.title")}</h2>
          <button type="button" autoFocus onClick={close} className="autopsy-ghost rc-press">{t("autopsy.engine.close")}<span aria-hidden><svg width="11" height="11" viewBox="0 0 16 16"><path d="m4 4 8 8m0-8-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg></span></button>
        </div>
        <ol className="mt-5 grid gap-3 sm:grid-cols-5">
          {steps.map(([k, line], i) => (
            <li key={k} className="flex gap-3 rounded-[16px] bg-white/[0.035] p-3.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)] sm:block">
              <svg width="48" height="44" viewBox="0 0 48 44" aria-hidden className="shrink-0 text-chalk">{icons[i]}</svg>
              <div>
                <p className="text-[14px] font-bold sm:mt-2">{i + 1} · {k}</p>
                <p className="mt-0.5 text-[13px] leading-snug text-chalk-dim">{line}</p>
              </div>
            </li>
          ))}
        </ol>
        <button type="button" onClick={() => go("story")} className="mt-5 text-[14px] font-semibold text-[#c6ff4d] underline underline-offset-4">{t("autopsy.engine.story")}</button>
      </div>
      </div>
    </div>
  );
}
