import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Evidence } from "../api/types";
import { clock, playerInfo } from "../lib/format";
import { rootLink } from "../lib/geometry";
import { loadGsap } from "../lib/motion";
import { go } from "../lib/nav";
import { useMatch } from "../store/matchStore";
import { demoHref, useDemos } from "../api/demos";
import { useUi } from "../store/uiStore";
import type { StackData, StackLabel, StackState } from "../three/timestackHero";

type Hero3D = typeof import("../three/timestackHero");

const WINDOW = 20; // seconds of build-up stacked under the goal

/** The goal as layers of seconds, read from the match track and the recorded counterfactual. */
export function useStackData(ev: Evidence | null): StackData | null {
  const track = useMatch((s) => s.track);
  const version = useMatch((s) => s.trackVersion);
  const replays = useMatch((s) => s.replays);
  const meta = useMatch((s) => s.meta);
  return useMemo(() => {
    if (!ev) return null;
    const root = rootLink(ev);
    if (!root) return null;
    const end = ev.goal.second;
    const seconds: number[] = [];
    for (let s = end - WINDOW; s <= end; s++) if (track.frame(s)) seconds.push(s);
    if (seconds.length < 6 || seconds[seconds.length - 1] - seconds[0] !== seconds.length - 1) return null;
    const ids = track.order;
    // The camera always frames the x=0 goal, so goals at the far end are turned 180° on the pitch.
    // Read the ball a second before the goal: at the goal second it is already back on the centre spot.
    const flip = track.frame(seconds[seconds.length - 2])!.ball[0] > 52.5;
    const P = (x: number, y: number): [number, number] => (flip ? [105 - x, 68 - y] : [x, y]);
    const pos = seconds.map((s) => {
      const f = track.frame(s)!;
      return ids.map((_, i) => P(f.pos[i * 2], f.pos[i * 2 + 1]));
    });
    const ball = seconds.map((s) => P(...track.frame(s)!.ball));
    const rep = replays[ev.goal_id]?.[root.evidence_id];
    const fix = (rep?.frames ?? [])
      .filter((f) => f.clock_s >= seconds[0] && f.clock_s <= end)
      .map((f) => {
        const p = f.players.find((x) => x.id === root.player_id);
        return { second: f.clock_s, culprit: p ? P(p.x, p.y) : P(0, 0), ball: P(...f.ball) };
      });
    const side = playerInfo(meta, root.player_id).side;
    // back line from the squad sheet: full-backs and centre-backs (positions ending in B)
    const lineIds = (meta?.[side].players ?? []).filter((p) => /B$/.test(p.position) && p.id !== root.player_id).map((p) => p.id);
    return {
      seconds,
      ids,
      pos,
      ball,
      culprit: root.player_id,
      faultSecond: Math.max(seconds[0], Math.min(end, root.second)),
      fix,
      lineIds,
      scorer: ev.goal.player_id,
      defendsLeft: true,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ev, version, replays, meta]);
}

export function TimestackStory({ ev }: { ev: Evidence | null }) {
  const { t } = useTranslation();
  const meta = useMatch((s) => s.meta);
  const reduced = useUi((s) => s.reducedMotion);
  const data = useStackData(ev);
  const section = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<HTMLDivElement>(null);
  const [second, setSecond] = useState<number | null>(null);
  const [chapter, setChapter] = useState(0);
  const root = ev ? rootLink(ev) : null;
  // the copy follows the example goal's mistake: out of line, or off his runner
  const lost = root?.bug_type === "MARKING_LOST";
  const culprit = root ? playerInfo(meta, root.player_id) : null;
  const scorer = ev ? playerInfo(meta, ev.goal.player_id) : null;


  useEffect(() => {
    if (!data || !canvas.current || !labels.current || !section.current || !culprit || !root || !ev) return;
    // three.js loads with the hero's picture, not with the page: the copy paints first
    let stop: (() => void) | null = null, gone = false;
    void import("../three/timestackHero").then((mod) => {
      if (gone || !canvas.current || !labels.current || !section.current) return;
      stop = mount(mod, data, canvas.current, labels.current, section.current);
    });
    return () => {
      gone = true;
      stop?.();
    };

    function mount({ LAYER, Timestack, stackPoint }: Hero3D, data: StackData, cv: HTMLCanvasElement, lb: HTMLDivElement, el: HTMLElement) {
    const N = data.seconds.length;
    const iFault = data.seconds.indexOf(data.faultSecond);
    const cj = data.ids.indexOf(data.culprit);
    // the fault and fix shots were framed for a mistake six layers up; follow it when it sits higher or lower
    const lift = (iFault - 6) * LAYER;
    const K = [
      { cx: -6, cy: 165, cz: 0.1, tx: -6, ty: 0, tz: 0 },
      { cx: 92, cy: 92, cz: 112, tx: -8, ty: 30, tz: 0 },
      { cx: 56, cy: 70, cz: 96, tx: -22, ty: 26, tz: 2 },
      { cx: 22, cy: 30 + lift, cz: 52, tx: -40, ty: iFault * LAYER, tz: 2 },
      { cx: 58, cy: 52 + lift, cz: 84, tx: -26, ty: 18 + lift, tz: 0 },
      { cx: 96, cy: 96, cz: 116, tx: -10, ty: 28, tz: 0 },
    ];
    const state: StackState = reduced
      ? { ...K[1], height: 1, draw: 1, scan: iFault, focus: 0.3, fault: 1, patch: 1, line: 1 }
      : { ...K[0], height: 0, draw: 0, scan: N - 1, focus: 0, fault: 0, patch: 0, line: 0 };
    const last = data.fix[data.fix.length - 1];
    const defs: StackLabel[] = [
      { text: t("stackp.tagGoal"), at: (s) => stackPoint(data.ball[N - 1][0], data.ball[N - 1][1], N - 1, s.height), show: (s) => s.height > 0.6 && s.patch < 0.5 },
      { text: t("stackp.tagFault"), bug: true, at: (s) => stackPoint(data.pos[iFault][cj][0], data.pos[iFault][cj][1], iFault, s.height), show: (s) => s.fault > 0.4 },
      ...(last ? [{ text: t("stackp.tagFix"), bug: true, at: (s: StackState) => stackPoint(last.ball[0], last.ball[1], last.second - data.seconds[0], s.height), show: (s: StackState) => s.patch > 0.7 }] : []),
          ];
    const engine = new Timestack(cv, lb, data, state, defs);
    let lastSecond = -1;
    engine.onSecond = (s) => {
      if (s !== lastSecond) setSecond((lastSecond = s));
    };

    const onResize = () => engine.resize();
    addEventListener("resize", onResize);
    let dragging = false;
    let lastX = 0;
    const down = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest("a,button")) return;
      dragging = true;
      lastX = e.clientX;
    };
    const move = (e: PointerEvent) => {
      if (!dragging) return;
      engine.yawTarget += (e.clientX - lastX) * 0.006;
      lastX = e.clientX;
    };
    const up = () => (dragging = false);
    el.addEventListener("pointerdown", down);
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);

    let ctx: { revert(): void } | null = null;
    let off = false;
    if (!reduced) {
      loadGsap().then(({ gsap }) => {
        if (off) return;
        ctx = gsap.context(() => {
          gsap
            .timeline({ defaults: { ease: "power2.inOut" }, scrollTrigger: { trigger: el, start: "top top", end: "bottom bottom", scrub: 1 } })
            .to(state, { ...K[1], height: 1, duration: 1 })
            .to(state, { draw: 1, duration: 0.8, ease: "none" }, 0.25)
            .to(state, { ...K[2], duration: 1 })
            .to(state, { scan: iFault, duration: 1, ease: "none" }, "<")
            .to(state, { ...K[3], focus: 1, fault: 1, line: 1, duration: 1 })
            .to(state, { ...K[4], patch: 1, focus: 0.55, line: 0.35, duration: 1 })
            .to(state, { ...K[5], focus: 0, scan: N - 1, duration: 1 });
          gsap.to("[data-squeeze]", { fontVariationSettings: '"wdth" 62', ease: "none", scrollTrigger: { trigger: el, start: "top top", end: "15% top", scrub: 0.6 } });
        }, el);
      });
    }

    const obs = [...el.querySelectorAll("[data-ch]")].map((c, i) => {
      const o = new IntersectionObserver(([e]) => e.isIntersecting && setChapter(i), { threshold: 0.5 });
      o.observe(c);
      return o;
    });

    return () => {
      off = true;
      ctx?.revert();
      obs.forEach((o) => o.disconnect());
      removeEventListener("resize", onResize);
      el.removeEventListener("pointerdown", down);
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      engine.dispose();
    };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, reduced]);

  if (!ev || !root || !culprit || !scorer) return <Hero second={null} />;

  return (
    <section ref={section} aria-label={t("stack.aria")} className="relative">
      <div className="sticky top-[var(--header-h)] h-[calc(100svh-var(--header-h))] overflow-hidden">
        <canvas ref={canvas} className="block h-full w-full cursor-grab touch-pan-y active:cursor-grabbing" role="img" aria-label={t("stack.canvas", { from: data ? clock(data.seconds[0]) : "", to: clock(ev.goal.second) })} />
        <div ref={labels} className="pointer-events-none absolute inset-0" aria-hidden="true" />
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_90%_at_70%_45%,transparent_40%,rgb(var(--turf-deep)/0.7)_100%)]" />
        <nav className="absolute right-6 top-1/2 hidden -translate-y-1/2 gap-2.5 md:grid" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <span key={i} className={`block h-[2px] transition-all duration-300 ${chapter === i ? "w-8 bg-flare" : "w-[18px] bg-turf-edge"}`} />
          ))}
        </nav>
        <div className="absolute bottom-5 right-6 hidden font-trace text-[11px] uppercase tracking-[0.12em] text-chalk-faint md:block">{t("stack.drag")}</div>
      </div>

      <div className="relative -mt-[calc(100svh-var(--header-h))]">
        <Chapter i={0}>
          <Hero second={second} />
        </Chapter>
        <Chapter i={1}>
          <Eyebrow>{t("stackp.ch1Eyebrow")}</Eyebrow>
          <H2>
            {t("stackp.ch1Title")} <span className="text-flare">{t("stackp.ch1TitleY")}</span>
          </H2>
          <P>{t("stackp.ch1Body")}</P>
        </Chapter>
        <Chapter i={2}>
          <Eyebrow>{t("stackp.ch2Eyebrow")}</Eyebrow>
          <H2>{t("stackp.ch2Title")}</H2>
          <P>{t("stackp.ch2Body")}</P>
          <ol className="mt-6 space-y-1 border-l border-turf-edge pl-4 font-trace text-[13px] leading-[1.8] text-chalk-dim" aria-label={t("stack.traceLabel")}>
            {(["goal", "shot", "pass", "run", "bug", "pass2"] as const).map((k) => (
              <li key={k} className={k === "bug" ? "font-semibold text-flare" : ""}>
                {t(k === "bug" && lost ? "stackp.trace.bugLost" : `stackp.trace.${k}`)}
              </li>
            ))}
          </ol>
        </Chapter>
        <Chapter i={3}>
          <Eyebrow>{t("stackp.ch3Eyebrow")}</Eyebrow>
          <H2>
            {t("stackp.ch3Title")} <span className="text-flare">{t("stackp.ch3TitleY")}</span>
          </H2>
          <P>{t(lost ? "stackp.ch3BodyLost" : "stackp.ch3Body")}</P>
          <P>{t("stackp.ch3Space")}</P>
        </Chapter>
        <Chapter i={4}>
          <Eyebrow>{t("stackp.ch4Eyebrow")}</Eyebrow>
          <H2>
            {t("stack.ch4Title")} <span className="text-flare">{t("stack.ch4TitleY")}</span>
          </H2>
          <P>{t("stackp.ch4Body")}</P>
        </Chapter>
        <Chapter i={5}>
          <Eyebrow>{t("stack.ch5Eyebrow")}</Eyebrow>
          <H2>{t("stack.ch5Title")}</H2>
          <P>{t("stack.ch5Body")}</P>
          <Ctas />
        </Chapter>
      </div>
    </section>
  );
}

function Hero({ second }: { second: number | null }) {
  const { t } = useTranslation();
  void second;
  return (
    <>
      <Eyebrow>{t("product.eyebrow")}</Eyebrow>
      <h1 id="hero-h" data-squeeze className="rc-fade-in mt-6 max-w-[9ch] font-display text-[clamp(46px,6.2vw,104px)] leading-[0.86] text-chalk [font-variation-settings:'wdth'_150]">
        {t("home.titleA")} {t("home.titleB")} <span className="text-flare">{t("home.titleBug")}</span>
      </h1>
      <p className="rc-fade-in mt-7 max-w-[40ch] text-[clamp(17px,1.5vw,20px)] leading-[1.55] text-chalk" style={{ animationDelay: "0.3s" }}>
        {t("home.lede")}
      </p>
      <DemoSwitch />
      <Ctas />
      <div className="mt-8 flex items-center gap-3 font-trace text-[12px] uppercase tracking-[0.12em] text-chalk-faint">
        <i className="rc-drip block h-8 w-px bg-chalk-faint" aria-hidden="true" />
        {t("stack.scroll")}
      </div>
    </>
  );
}

/** The demo matches, right in the hero: picking one rebuilds the stack from its goal. */
function DemoSwitch() {
  const { t } = useTranslation();
  const demos = useDemos();
  return (
    <div className="mt-6">
      <div className="text-[13px] text-chalk-dim">{t("product.switchLabel")}</div>
      <ul className="mt-2.5 flex flex-wrap gap-2">
        {demos.map((d) => (
          <li key={d.id}>
            <a
              href={demoHref(d.id, "home")}
              aria-current={d.current ? "true" : undefined}
              className={`rc-press inline-flex min-h-[40px] items-center gap-2 rounded-full px-3.5 text-[13px] font-semibold tabular-nums ring-1 ring-inset ${d.current ? "bg-chalk text-turf ring-chalk" : "text-chalk ring-turf-edge hover:ring-chalk-faint"}`}
            >
              <span className="opacity-60">{d.n}</span>
              {d.meta && d.score ? `${d.meta.home.short_name} ${d.score[0]}–${d.score[1]} ${d.meta.away.short_name}` : t("product.demoLabel", { n: d.n })}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Ctas() {
  const { t } = useTranslation();
  return (
    <div className="mt-8 flex flex-wrap gap-3">
      <button type="button" onClick={() => go("story")} className="rc-press inline-flex h-[52px] items-center gap-2.5 rounded-[4px] bg-flare px-6 font-display text-[14px] tracking-[0.04em] text-flare-ink [font-variation-settings:'wdth'_120] hover:brightness-105">
        <svg width="11" height="11" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M4 2.2v9.6a.6.6 0 0 0 .9.5l7.6-4.8a.6.6 0 0 0 0-1L4.9 1.7a.6.6 0 0 0-.9.5z" fill="currentColor" />
        </svg>
        {t("home.watch")}
      </button>
      <button type="button" onClick={() => go("explore")} className="rc-press inline-flex h-[52px] items-center rounded-[4px] px-6 font-display text-[14px] tracking-[0.04em] text-chalk ring-1 ring-inset ring-chalk [font-variation-settings:'wdth'_120] hover:bg-chalk/10">
        {t("home.explore")}
      </button>
    </div>
  );
}

function Chapter({ i, children }: { i: number; children: ReactNode }) {
  // on phones the copy sits under the stack; the opening chapter fits the first screen
  const size = i === 0 ? "min-h-[calc(100svh-var(--header-h))] pb-8" : "min-h-[150svh] pb-[14svh]";
  return (
    <div data-ch={i} className={`pointer-events-none flex items-end px-5 sm:px-10 md:min-h-[115svh] md:items-center md:pb-0 ${size}`}>
      <div className="pointer-events-auto max-w-[480px] bg-gradient-to-b from-turf-deep/0 via-turf-deep/90 to-turf-deep/90 pt-10 md:bg-none md:pt-0">{children}</div>
    </div>
  );
}

const Eyebrow = ({ children }: { children: ReactNode }) => <div className="rc-eyebrow font-trace text-[12px] uppercase tracking-[0.14em]">{children}</div>;
const H2 = ({ children }: { children: ReactNode }) => <h2 className="mt-5 font-display text-[clamp(36px,5.6vw,84px)] leading-[0.88] text-chalk">{children}</h2>;
const P = ({ children }: { children: ReactNode }) => <p className="mt-5 max-w-[42ch] text-[16px] leading-[1.6] text-chalk-dim md:text-[17px]">{children}</p>;
