import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useAnalysis, useStacks, type Analysis, type GoalRow, type Moment, type Side, type StackChance, type Stacks, type Suspect, type XY } from "../api/analysis";
import { useDemos } from "../api/demos";
import { SHOWCASE_MATCH } from "../api/rest";
import type { MatchMeta } from "../api/types";
import { Badge } from "../components/bits";
import { DepthSwitch } from "../components/DepthSwitch";
import { mistakeWords } from "../i18n/words";
import { useNearViewport } from "../lib/device";
import { matchMinute, surname } from "../lib/format";
import { pageHref } from "../lib/nav";
import { useUi, type Depth } from "../store/uiStore";
import "./match/match.css";
import "./match/strings";

/**
 * Match analysis: Chelsea 4–4 Manchester City, the only match the site covers. The scoreboard with
 * the minutes a fan would say, how the lead swung shot by shot, every goal explained (how it went in
 * and what Root Cause found), where the shots came from with each team always attacking the same
 * way, the numbers side by side, and the players. Data: stacks.json (web/tools/export_stacks.py) and
 * analysis.json; shots, on target and expected goals are all counted from the same 30 shots.
 */
export function Match() {
  const { t } = useTranslation();
  const q = useStacks();
  const an = useAnalysis();
  const meta = useDemos().find((d) => d.id === SHOWCASE_MATCH)?.meta ?? null;
  const depth = useUi((u) => u.depth);
  const reduced = useUi((u) => u.reducedMotion);
  const [sel, setSel] = useState<number | null>(null);
  const shotsRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!meta || !q.data) return;
    document.title = `${meta.home.name} ${q.data.score[0]}–${q.data.score[1]} ${meta.away.name} · ${t("match.eyebrow")} · Root Cause`;
  }, [meta, q.data, t]);

  if (!q.data) {
    return (
      <div role="status" className="mx grid min-h-[70dvh] place-items-center bg-turf-deep px-6">
        {q.error ? <p className="max-w-[40ch] text-center text-[17px] text-chalk-dim">{t("match.failed")}</p> : (
          <div className="mx-loader"><span aria-hidden /><p>{t("match.loading")}</p></div>
        )}
      </div>
    );
  }
  const s = q.data;
  // a shot picked anywhere on the page opens in the shot map
  const pickShot = (seq: number) => {
    setSel(seq);
    requestAnimationFrame(() => (document.getElementById("shot-map") ?? shotsRef.current)?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" }));
  };

  return (
    <div className="mx min-h-[calc(100dvh-var(--header-h))] overflow-x-clip bg-turf-deep pb-28">
      <Hero s={s} meta={meta} />
      <Dock />
      <Section id="swing" title={t("match.swing.title")} sub={t("match.swing.sub", { home: club(meta, "home"), away: club(meta, "away") })}>
        <Swing s={s} meta={meta} sel={sel} onPick={pickShot} />
      </Section>
      <Section id="goals" title={t("match.goals.title")} sub={t("match.goals.sub")}>
        <Goals s={s} meta={meta} depth={depth} />
      </Section>
      <Section id="shots" title={t("match.shots.title")} sub={shotsLede(s, meta, t)} innerRef={shotsRef}>
        <Shots s={s} meta={meta} depth={depth} sel={sel} onSel={setSel} />
      </Section>
      <Section id="numbers" title={t("match.numbers.title")} sub={t("match.numbers.sub")}>
        <Numbers s={s} a={an.data ?? null} meta={meta} depth={depth} />
      </Section>
      <Section id="players" title={t("match.players.title")} sub={t("match.players.sub")}>
        <Players s={s} meta={meta} onShow={pickShot} />
      </Section>
      <End s={s} />
    </div>
  );
}

// ------------------------------------------------------------------------------------ helpers

type T = ReturnType<typeof useTranslation>["t"];
const SIDES: Side[] = ["home", "away"];
/** Chelsea in floodlight white, City in their sky blue: both read on the navy panels */
const COL: Record<Side, string> = { home: "#f3f5ff", away: "#7cc7f2" };
const pct = (v: number) => Math.round(v * 100);
const club = (meta: MatchMeta | null, side: Side) => meta?.[side].name ?? (side === "home" ? "Home" : "Away");

function useNames(s: Stacks) {
  return useMemo(
    () => ({
      full: (id?: string | null) => (id ? s.names[id]?.name ?? id : ""),
      short: (id?: string | null) => (id ? surname(s.names[id]?.name ?? id) : ""),
      number: (id: string) => s.names[id]?.number ?? "",
      position: (id: string) => s.names[id]?.position ?? "",
    }),
    [s],
  );
}

const minuteOf = (s: Stacks, second: number) => matchMinute(second, s.half_s);
/** 45+1′ with the "+1" small and raised, as a broadcast writes it, so it reads in the big type */
function Min({ s, second }: { s: Stacks; second: number }) {
  const m = minuteOf(s, second), k = m.indexOf("+");
  if (k < 0) return <>{m}</>;
  return (
    <>
      {m.slice(0, k)}
      <span className="ml-[0.03em] align-[0.5em] text-[0.48em] tracking-normal">{m.slice(k, -1)}</span>′
    </>
  );
}

/** The Autopsy names a traced goal by its trace, any other goal by its second. */
const autopsyHref = (s: Stacks, g: GoalRow) => pageHref("autopsy", { demo: SHOWCASE_MATCH, goal: g.goal_id || `${s.match_id}-s${g.s}` });

/** The score after each goal, and who led. */
function scoreline(s: Stacks) {
  let h = 0, a = 0;
  return s.goals.map((g) => {
    if (g.side === "home") h++;
    else a++;
    return { g, after: [h, a] as [number, number], lead: (h > a ? "home" : a > h ? "away" : null) as Side | null };
  });
}

/** One line of what happened: who kept taking the lead and who kept coming back. */
function storyLine(s: Stacks, meta: MatchMeta | null, t: T) {
  let h = 0, a = 0;
  const leads = { home: 0, away: 0 }, levels = { home: 0, away: 0 };
  for (const g of s.goals) {
    const before = h - a;
    if (g.side === "home") h++;
    else a++;
    const d = h - a;
    if (d > 0 && before <= 0) leads.home++;
    if (d < 0 && before >= 0) leads.away++;
    if (d === 0) levels[g.side]++;
  }
  const last = s.goals[s.goals.length - 1];
  const leader: Side = leads.away >= leads.home ? "away" : "home", other: Side = leader === "home" ? "away" : "home";
  if (last && h === a && leads[leader] > 1 && levels[other] >= leads[leader] && last.side === other) {
    return t(last.how?.kind === "penalty" ? "match.summary.comebackPen" : "match.summary.comeback", {
      leader: club(meta, leader), other: club(meta, other), n: leads[leader], min: minuteOf(s, last.s),
    });
  }
  return t("match.summary.plain", { n: s.goals.length, home: club(meta, "home"), away: club(meta, "away"), h, a });
}

function tallyOf(s: Stacks, side: Side) {
  const cs = s.chances.filter((c) => c.side === side);
  return {
    shots: cs.length,
    goals: cs.filter((c) => c.outcome === "goal").length,
    on: cs.filter((c) => c.outcome === "goal" || c.outcome === "saved").length,
    xg: cs.reduce((n, c) => n + c.xg, 0),
  };
}

function shotsLede(s: Stacks, meta: MatchMeta | null, t: T) {
  const h = tallyOf(s, "home"), a = tallyOf(s, "away");
  const v = { home: club(meta, "home"), away: club(meta, "away"), hs: h.shots, as: a.shots, hx: h.xg.toFixed(1), ax: a.xg.toFixed(1), hg: h.goals, ag: a.goals, g: h.goals };
  return t(h.goals === a.goals ? "match.shots.subSame" : "match.shots.subDiff", v);
}

/** A shot's freeze frame turned so the home side attacks right and the away side left, whichever
 *  end they played that half (read from where the shooting side's keeper stands). */
function facing(c: StackChance): { ball: XY; pos: XY[] } {
  const keeper = c.frame.pos[c.side === "home" ? 0 : 11];
  const flip = keeper[0] < 52.5 !== (c.side === "home");
  const f = (p: XY): XY => (flip ? [105 - p[0], 68 - p[1]] : p);
  return { ball: f(c.frame.ball), pos: c.frame.pos.map(f) };
}

const Arrow = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden><path d="M5 11 11 5M6 5h5v5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
);

function Section({ id, title, sub, children, innerRef }: { id: string; title: string; sub?: string; children: ReactNode; innerRef?: React.Ref<HTMLElement> }) {
  const ref = useRef<HTMLDivElement>(null);
  const near = useNearViewport(ref, "-80px");
  return (
    <section id={id} ref={innerRef} aria-labelledby={`${id}-h`} className="mx-auto max-w-[1280px] scroll-mt-[calc(var(--header-h)+76px)] px-4 pt-20 sm:px-8 sm:pt-28">
      <div ref={ref} className={`mx-rise ${near ? "is-in" : ""}`}>
        <h2 id={`${id}-h`} className="font-display text-[clamp(32px,4.6vw,58px)] font-extrabold leading-[0.98] tracking-display text-chalk [text-wrap:balance]">{title}</h2>
        {sub && <p className="mt-3 max-w-[62ch] text-[16px] leading-relaxed text-chalk-dim sm:text-[17px]">{sub}</p>}
        <div className="mt-8">{children}</div>
      </div>
    </section>
  );
}

// ----------------------------------------------------------------------------------------- hero

function Hero({ s, meta }: { s: Stacks; meta: MatchMeta | null }) {
  const { t, i18n } = useTranslation();
  const n = useNames(s);
  const date = meta?.date
    ? new Intl.DateTimeFormat(i18n.language === "hi" ? "hi-IN" : i18n.language, { day: "numeric", month: "long", year: "numeric" }).format(new Date(`${meta.date}T12:00:00`))
    : "";
  const line = [meta?.competition, date, meta?.stadium?.split(",")[0]].filter(Boolean).join(" · ");
  // each scorer once, with every minute he scored: "Haaland 25′ (pen), 47′"
  const scorers = (side: Side) => {
    const by = new Map<string, string[]>();
    for (const g of s.goals.filter((x) => x.side === side)) {
      const m = minuteOf(s, g.s) + (g.how?.kind === "penalty" ? ` (${t("match.pen")})` : "");
      by.set(g.scorer, [...(by.get(g.scorer) ?? []), m]);
    }
    return [...by].map(([id, ms]) => `${n.short(id)} ${ms.join(", ")}`);
  };
  const found = s.goals.filter((g) => g.verdict || g.how?.penalty).length;
  return (
    <section className="mx-auto max-w-[1280px] px-4 pt-10 sm:px-8 sm:pt-14">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <span className="mx-eyebrow"><i aria-hidden />{t("match.eyebrow")}</span>
          {line && <p className="text-[14px] text-chalk-dim">{line}</p>}
        </div>
        <DepthSwitch className="bg-[#0b1a8a]/60" />
      </div>

      <h1 className="sr-only">{`${club(meta, "home")} ${s.score[0]}–${s.score[1]} ${club(meta, "away")}`}</h1>
      <div aria-hidden className="mt-10 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-3 sm:mt-14 sm:gap-8">
        {SIDES.map((side, k) => (
          <div key={side} className={`flex min-w-0 flex-col gap-3 ${k === 0 ? "items-end text-right" : "order-3 items-start text-left"}`}>
            <Badge club={meta?.[side] ?? null} size={56} />
            {/* sized so "MANCHESTER" always fits its column; below a tablet, the short name */}
            <p className="font-display text-[clamp(28px,3.6vw,52px)] font-black uppercase leading-[0.95] tracking-display text-chalk [text-wrap:balance]">
              <span className="md:hidden">{meta?.[side].short_name ?? club(meta, side)}</span>
              <span className="hidden md:inline">{club(meta, side)}</span>
            </p>
            <p className="-mt-1 text-[13px] font-semibold text-chalk-dim md:hidden">{club(meta, side)}</p>
            <ul className="grid gap-1 text-[13px] text-chalk-dim sm:text-[15px]">
              {scorers(side).map((x) => <li key={x}>{x}</li>)}
            </ul>
          </div>
        ))}
        <p className="order-2 pt-[60px] font-display text-[clamp(48px,9vw,128px)] font-black leading-[0.82] tracking-display text-chalk tabular-nums sm:pt-[70px]">
          {s.score[0]}<span className="mx-1 text-chalk-faint sm:mx-3">–</span>{s.score[1]}
        </p>
      </div>

      <p className="mx-auto mt-10 max-w-[46ch] text-balance text-center text-[clamp(18px,2vw,24px)] font-semibold leading-snug text-chalk">
        {storyLine(s, meta, t)}
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
        <span className="mx-chip !py-2.5 !text-[13px]"><i aria-hidden className="block h-1.5 w-1.5 rounded-full bg-flare shadow-[0_0_8px_rgb(var(--flare))]" />{t("match.traced", { n: found, total: s.goals.length })}</span>
        <a href={pageHref("lab", { demo: SHOWCASE_MATCH })} className="mx-ghost rc-press">
          {t("match.toLab")}
          <span aria-hidden><Arrow /></span>
        </a>
      </div>
    </section>
  );
}

/** The section dock: a glass pill that follows the page and lights the section in view. */
function Dock() {
  const { t } = useTranslation();
  const ids = ["swing", "goals", "shots", "numbers", "players"] as const;
  const [on, setOn] = useState<string>("swing");
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const pick = () => {
      let cur: string = ids[0];
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= innerHeight * 0.4) cur = id;
      }
      setOn(cur);
    };
    pick();
    const io = new IntersectionObserver(pick, { rootMargin: "-35% 0px -55% 0px" });
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) io.observe(el);
    }
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navRef.current, a = nav?.querySelector<HTMLElement>(`a[href="#${on}"]`);
    if (!nav || !a || nav.scrollWidth <= nav.clientWidth) return;
    nav.scrollTo({ left: a.offsetLeft - nav.clientWidth / 2 + a.offsetWidth / 2, behavior: useUi.getState().reducedMotion ? "auto" : "smooth" });
  }, [on]);
  return (
    <div className="sticky top-[calc(var(--header-h)+10px)] z-30 mt-12 flex justify-center px-4">
      <nav ref={navRef} aria-label={t("match.nav.label")} className="mx-dock flex max-w-full gap-1 overflow-x-auto">
        {ids.map((id) => (
          <a
            key={id}
            href={`#${id}`}
            aria-current={on === id ? "true" : undefined}
            onClick={(e) => {
              e.preventDefault();
              document.getElementById(id)?.scrollIntoView({ behavior: useUi.getState().reducedMotion ? "auto" : "smooth", block: "start" });
            }}
          >
            {t(`match.nav.${id}`)}
          </a>
        ))}
      </nav>
    </div>
  );
}

// ---------------------------------------------------------------------------------- the swing

/** Every shot as a line from the middle (home above, away below; taller is a better chance), the
 *  goals named, and a band through the middle coloured by who was ahead. Both halves at their
 *  real length, half-time between them. */
function Swing({ s, meta, sel, onPick }: { s: Stacks; meta: MatchMeta | null; sel: number | null; onPick(seq: number): void }) {
  const { t } = useTranslation();
  const n = useNames(s);
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(1100);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const narrow = w < 640, pills = w >= 900;
  const half = s.half_s ?? s.duration_s, dur = s.duration_s;
  const H = narrow ? 250 : 330, padX = narrow ? 8 : 18, gap = narrow ? 22 : 34;
  const top = narrow ? 26 : 40, axis = 30, room = narrow ? 18 : 30;
  const y0 = Math.round((top + (H - axis - room)) / 2);
  const reach = y0 - 10 - top;
  const inner = w - 2 * padX - gap;
  const w1 = inner * (half / dur), w2 = inner - w1;
  const x = (sec: number) => (sec < half ? padX + (sec / half) * w1 : padX + w1 + gap + ((sec - half) / Math.max(1, dur - half)) * w2);
  const len = (xg: number) => 10 + Math.sqrt(Math.min(xg, 0.8) / 0.8) * (reach - 10);

  // who was ahead, between goals, cut at half-time
  const rows = scoreline(s);
  const segs: { from: number; to: number; lead: Side | null }[] = [];
  let from = 0, lead: Side | null = null;
  for (const r of rows) {
    segs.push({ from, to: r.g.s, lead });
    from = r.g.s;
    lead = r.lead;
  }
  segs.push({ from, to: dur, lead });
  const parts = segs.flatMap((g) =>
    [[g.from, Math.min(g.to, half)], [Math.max(g.from, half), g.to]].filter(([a, b]) => b > a).map(([a, b]) => ({ lead: g.lead, x1: x(a), x2: b === half ? padX + w1 : x(b) })),
  );
  const band = (l: Side | null) => (l ? COL[l] : "rgba(255,255,255,0.22)");

  // goal labels, nudged up (or down) a row when they would run into the previous one
  const goalLabels = useMemo(() => {
    const out = new Map<number, { level: number; anchor: "start" | "middle" | "end" }>();
    for (const side of SIDES) {
      const ends: number[] = [];
      for (const g of s.goals.filter((g) => g.side === side)) {
        const text = narrow ? minuteOf(s, g.s) : `${n.short(g.scorer)} ${minuteOf(s, g.s)}`;
        const tw = text.length * (narrow ? 6 : 7), gx = x(g.s);
        const anchor = gx - tw / 2 < 4 ? "start" : gx + tw / 2 > w - 4 ? "end" : "middle";
        const left = anchor === "start" ? gx : anchor === "end" ? gx - tw : gx - tw / 2;
        let level = 0;
        while (ends[level] != null && left < ends[level] + 8) level++;
        ends[level] = left + tw;
        out.set(g.seq, { level, anchor });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s, w, narrow]);

  const ticks: [number, string][] = [[0, "0′"], [900, "15′"], [1800, "30′"], [2700, "45′"], [half + 900, "60′"], [half + 1800, "75′"], [half + 2700, "90′"]];
  const shots = [...s.chances].sort((a, b) => a.xg - b.xg);
  return (
    <div className="mx-tray">
      <div className="mx-core p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-3 text-[13px] text-chalk-dim">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-chalk-faint">{t("match.swing.shotsKey")}</span>
            {SIDES.map((side) => (
              <span key={side} className="inline-flex items-center gap-2">
                <i aria-hidden className="block h-2.5 w-2.5 rounded-full" style={{ background: COL[side] }} />
                {club(meta, side)}
                <span className="text-chalk-faint">{side === "home" ? "↑" : "↓"}</span>
              </span>
            ))}
            <span className="inline-flex items-center gap-2"><i aria-hidden className="block h-3 w-px bg-chalk/70" />{t("match.swing.taller")}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-chalk-faint">{t("match.swing.aheadKey")}</span>
            {SIDES.map((side) => (
              <span key={side} className="inline-flex items-center gap-2"><i aria-hidden className="block h-1.5 w-6 rounded-full" style={{ background: COL[side] }} />{club(meta, side)}</span>
            ))}
            <span className="inline-flex items-center gap-2"><i aria-hidden className="block h-1.5 w-6 rounded-full bg-white/25" />{t("match.swing.level")}</span>
          </div>
        </div>
        <div ref={box} className="mt-4">
          <svg width={w} height={H} viewBox={`0 0 ${w} ${H}`} className="mx-svg block max-w-full" role="img" aria-label={t("match.swing.label")}>
            {/* the two halves' floors */}
            {[[padX, w1], [padX + w1 + gap, w2]].map(([x0, ww], k) => (
              <rect key={k} x={x0} y={top - 6} width={ww} height={H - axis - top - room + 12} rx="10" fill="rgba(255,255,255,0.03)" />
            ))}
            {/* who was ahead */}
            {parts.map((p, k) => (
              <rect key={k} x={p.x1} y={y0 - 4} width={Math.max(0, p.x2 - p.x1)} height="8" rx="4" fill={band(p.lead)} opacity={p.lead ? 0.92 : 1} />
            ))}
            <text x={padX + w1 + gap / 2} y={y0 + 4} textAnchor="middle" fontSize="10.5" fontWeight="700" fill="rgb(var(--chalk-faint))">{t("match.swing.ht")}</text>
            {/* every shot */}
            {shots.map((c) => {
              const up = c.side === "home", gx = x(c.s), L = len(c.xg);
              const y1 = up ? y0 - 8 : y0 + 8, y2 = up ? y1 - L : y1 + L;
              const goal = c.outcome === "goal", on = sel === c.seq;
              const tip = t("match.swing.tip", { min: minuteOf(s, c.s), name: n.full(c.shooter), outcome: t(`match.shots.outcome.${c.outcome}`), p: pct(c.xg) });
              return (
                <g key={c.seq} className="mx-hit" onClick={() => onPick(c.seq)}>
                  <title>{tip}</title>
                  <line x1={gx} y1={y1} x2={gx} y2={y2} stroke={on ? "rgb(var(--flare))" : COL[c.side]} strokeWidth={goal ? 2.4 : 1.5} opacity={goal || on ? 1 : 0.5} />
                  <circle cx={gx} cy={y2} r={goal ? 6 : 3.2} fill={goal ? COL[c.side] : "#0b1a8a"} stroke={on ? "rgb(var(--flare))" : COL[c.side]} strokeWidth={goal ? 2 : 1.4} />
                  <circle cx={gx} cy={(y1 + y2) / 2} r="10" fill="transparent" />
                </g>
              );
            })}
            {/* the goals, named */}
            {s.goals.map((g) => {
              const up = g.side === "home", gx = x(g.s), L = len(g.xg), lab = goalLabels.get(g.seq);
              const y2 = up ? y0 - 8 - L : y0 + 8 + L, lv = (lab?.level ?? 0) * 15;
              return (
                <text key={g.seq} x={gx} y={up ? y2 - (narrow ? 9 : 12) - lv : y2 + (narrow ? 16 : 22) + lv} textAnchor={lab?.anchor ?? "middle"} fontSize={narrow ? 11 : 12.5} fontWeight="700" fill={COL[g.side]} stroke="#0a1a86" strokeWidth="4" paintOrder="stroke" strokeLinejoin="round">
                  {narrow ? minuteOf(s, g.s) : `${n.short(g.scorer)} ${minuteOf(s, g.s)}`}
                </text>
              );
            })}
            {/* the score after each goal, on the band */}
            {pills && rows.map((r) => {
              const gx = x(r.g.s);
              return (
                <g key={r.g.seq}>
                  <rect x={gx - 19} y={y0 - 10} width="38" height="20" rx="10" fill="#081370" stroke={band(r.lead)} strokeWidth="1.4" />
                  <text x={gx} y={y0 + 4.2} textAnchor="middle" fontSize="11.5" fontWeight="800" fill="#f3f5ff">{r.after[0]}–{r.after[1]}</text>
                </g>
              );
            })}
            {/* the clock */}
            {ticks.map(([sec, label]) => (
              <g key={label}>
                <line x1={x(sec)} y1={H - axis + 2} x2={x(sec)} y2={H - axis + 7} stroke="rgba(255,255,255,0.35)" />
                <text x={x(sec)} y={H - 8} textAnchor={sec === 0 ? "start" : "middle"} fontSize="11" fill="rgb(var(--chalk-faint))">{label}</text>
              </g>
            ))}
            <text x={w - padX} y={H - 8} textAnchor="end" fontSize="11" fontWeight="700" fill="rgb(var(--chalk-faint))">{t("match.swing.ft")}</text>
          </svg>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------- the goals

function Goals({ s, meta, depth }: { s: Stacks; meta: MatchMeta | null; depth: Depth }) {
  const rows = scoreline(s);
  return (
    <ol className="grid gap-5">
      {rows.map((r) => (
        <li key={r.g.goal_id} id={`goal-${r.g.n}`} className="scroll-mt-[calc(var(--header-h)+80px)]">
          <GoalCard s={s} meta={meta} depth={depth} g={r.g} after={r.after} />
        </li>
      ))}
    </ol>
  );
}

const KINDS = ["penalty", "corner_header", "open_play", "counter_tap_in", "rebound", "deflected_strike"];
const BUGS = ["FOUL_IN_BOX", "MARKING_LOST", "LATE_STEP_UP", "COLLISION"];

function GoalCard({ s, meta, depth, g, after }: { s: Stacks; meta: MatchMeta | null; depth: Depth; g: GoalRow; after: [number, number] }) {
  const { t } = useTranslation();
  const n = useNames(s);
  const ref = useRef<HTMLDivElement>(null);
  const near = useNearViewport(ref, "-60px");
  const how = g.how ?? { kind: null, assist: g.assist };
  const kind = how.kind ?? "";
  const pen = how.penalty;
  const ver = g.verdict;
  const assist = how.assist ? n.short(how.assist) : "";
  const howLine = kind === "penalty" && pen
    ? t("match.goals.how.penalty", { by: n.short(pen.by), on: n.short(pen.on) })
    : KINDS.includes(kind)
      ? t(`match.goals.how.${kind}${assist ? "" : "Solo"}`, { assist, d: Math.round(g.d), off: how.deflected_off ?? "" })
      : t("match.goals.how.other", { d: Math.round(g.d) });
  const mistake = (x: Suspect) => {
    const k = BUGS.includes(x.bug) && !(["FOUL_IN_BOX", "MARKING_LOST"].includes(x.bug) && !x.runner) && !(x.bug === "COLLISION" && !x.partner) ? x.bug : "other";
    return t(`match.goals.mistake.${k}`, { name: n.short(x.id), runner: n.short(x.runner), mate: n.short(x.partner), what: mistakeWords(x.bug, { lower: true }) });
  };
  const culprit = ver ? ver.suspects.find((x) => x.id === ver.culprit) ?? ver.suspects[0] : null;
  const found = !!ver || !!pen;
  const bar = (label: string, v: number, lime: boolean, value: string) => (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span className="text-chalk-dim">{label}</span>
        <span className="font-semibold tabular-nums text-chalk">{value}</span>
      </div>
      <span className="mx-bar"><i className={lime ? "is-lime" : ""} style={{ width: near ? `${Math.max(1.5, v * 100)}%` : "0%" }} /></span>
    </div>
  );

  return (
    <article className={`mx-tray ${found ? "is-lime" : ""}`}>
      <div ref={ref} className="mx-core grid gap-6 p-5 sm:p-7 lg:grid-cols-[150px_minmax(0,1fr)_minmax(0,300px)] lg:gap-8">
        {/* when, and the score it made */}
        <div className="flex items-center justify-between gap-4 lg:flex-col lg:items-start lg:justify-start">
          <p className="font-display text-[44px] font-black leading-none tracking-display text-chalk tabular-nums sm:text-[52px]"><Min s={s} second={g.s} /></p>
          <p className="mx-score" aria-label={`${club(meta, "home")} ${after[0]}–${after[1]} ${club(meta, "away")}`}>
            {meta?.home.short_name}
            <b className={g.side === "home" ? "is-new" : ""}>{after[0]}</b>
            <span aria-hidden>–</span>
            <b className={g.side === "away" ? "is-new" : ""}>{after[1]}</b>
            {meta?.away.short_name}
          </p>
        </div>

        {/* who, how, and what Root Cause found */}
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Badge club={meta?.[g.side] ?? null} size={26} />
            <span className="font-display text-[22px] font-extrabold leading-tight text-chalk sm:text-[26px]">{n.full(g.scorer)}</span>
            <span className="text-[14px] text-chalk-faint">{club(meta, g.side)}</span>
          </p>
          <p className="mt-2 text-[16px] leading-relaxed text-chalk-dim">{howLine}</p>
          <div className="mt-5 border-t border-white/10 pt-5">
            <span className={`mx-eyebrow ${found ? "" : "is-chalk"}`}><i aria-hidden />{t(found ? "match.goals.found" : "match.goals.clean")}</span>
            {ver && culprit ? (
              <>
                <p className="mt-3 font-display text-[20px] font-extrabold leading-snug text-chalk sm:text-[22px]">{mistake(culprit)}</p>
                <p className="mt-1 text-[16px] font-bold text-flare">{t("match.goals.blame", { pct: culprit.blame_pct })}</p>
                {ver.suspects.length > 1 && (
                  <div className="mt-4">
                    <p className="text-[12px] font-semibold uppercase tracking-[0.12em] text-chalk-faint">{t("match.goals.split")}</p>
                    <div className="mt-2 flex h-2.5 overflow-hidden rounded-full bg-white/10" aria-hidden>
                      {ver.suspects.map((x, k) => (
                        <i key={x.id} className="block h-full transition-[width] duration-[1400ms] ease-out" style={{ width: near ? `${x.blame_pct}%` : "0%", background: k === 0 ? "rgb(var(--flare))" : `rgba(243,245,255,${0.62 - k * 0.18})` }} />
                      ))}
                    </div>
                    <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-chalk-dim">
                      {ver.suspects.map((x, k) => (
                        <span key={x.id} className={k === 0 ? "font-semibold text-flare" : ""}>
                          {n.short(x.id)} {x.blame_pct}%{x.bug === "DUEL_LOST" ? " *" : ""}{depth === "expert" && k > 0 ? ` · ${mistakeWords(x.bug, { lower: true })}` : ""}
                        </span>
                      ))}
                    </p>
                    {ver.suspects.some((x) => x.bug === "DUEL_LOST") && <p className="mt-1.5 text-[12.5px] leading-snug text-chalk-faint">{t("match.goals.estimateNote")}</p>}
                  </div>
                )}
              </>
            ) : pen ? (
              <>
                <p className="mt-3 font-display text-[20px] font-extrabold leading-snug text-chalk sm:text-[22px]">{t("match.goals.penFoul", { by: n.short(pen.by), on: n.short(pen.on) })}</p>
                <p className="mt-2 text-[15px] text-chalk-dim">{t("match.goals.penLine", { before: pct(pen.xg_before ?? 0), after: pct(g.xg) })}</p>
              </>
            ) : (
              <>
                <p className="mt-3 font-display text-[20px] font-extrabold leading-snug text-chalk sm:text-[22px]">{t("match.goals.chanceLine", { p: pct(g.xg), d: Math.round(g.d) })}</p>
                {how.tested && (
                  <p className="mt-2 text-[15px] leading-relaxed text-chalk-dim">
                    {t(`match.goals.still${how.tested.base >= how.tested.trials ? "All" : "Some"}${how.tested.n_tested === 1 ? "One" : ""}`, { base: how.tested.base, n: how.tested.trials })}
                  </p>
                )}
              </>
            )}
          </div>
        </div>

        {/* the test, and the way in */}
        <div className="flex flex-col gap-4">
          {ver ? (
            <>
              <p className="text-[12px] font-semibold uppercase tracking-[0.12em] text-chalk-faint">{t("match.goals.replays", { n: ver.trials })}</p>
              {bar(t("match.goals.asPlayed"), ver.baseline_goals / ver.trials, false, depth === "expert" ? t("match.goals.goalCount", { g: ver.baseline_goals, n: ver.trials }) : t("match.goals.goalPct", { p: pct(ver.baseline_goals / ver.trials) }))}
              {bar(t("match.goals.fixed", { name: n.short(ver.culprit) }) + (ver.bug === "DUEL_LOST" ? ` (${t("match.goals.estimate")})` : ""), ver.fixed_goals / ver.trials, true, depth === "expert" ? t("match.goals.goalCount", { g: ver.fixed_goals, n: ver.trials }) : t("match.goals.goalPct", { p: pct(ver.fixed_goals / ver.trials) }))}
            </>
          ) : pen ? (
            <>
              {bar(t("match.goals.before"), pen.xg_before ?? 0, false, `${pct(pen.xg_before ?? 0)}%`)}
              {bar(t("match.goals.penalty"), g.xg, true, `${pct(g.xg)}%`)}
            </>
          ) : how.tested ? (
            <>
              {bar(t("match.goals.chance"), g.xg, false, `${pct(g.xg)}%`)}
              {bar(t("match.goals.still"), how.tested.base / how.tested.trials, false, depth === "expert" ? t("match.goals.goalCount", { g: how.tested.base, n: how.tested.trials }) : `${pct(how.tested.base / how.tested.trials)}%`)}
            </>
          ) : (
            bar(t("match.goals.chance"), g.xg, false, `${pct(g.xg)}%`)
          )}
          <a href={autopsyHref(s, g)} className={`mx-solid rc-press mt-auto self-start ${found ? "" : "is-chalk"}`}>
            {t(found ? "match.goals.open" : "match.goals.watch")}
            <span aria-hidden><Arrow /></span>
          </a>
        </div>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------------- the shots

function Shots({ s, meta, depth, sel, onSel }: { s: Stacks; meta: MatchMeta | null; depth: Depth; sel: number | null; onSel(seq: number | null): void }) {
  const { t } = useTranslation();
  const n = useNames(s);
  const [team, setTeam] = useState<"both" | Side>("both");
  const [goalsOnly, setGoalsOnly] = useState(false);
  const list = useMemo(() => [...s.chances].sort((a, b) => a.s - b.s), [s]);
  const shown = list.filter((c) => (team === "both" || c.side === team) && (!goalsOnly || c.outcome === "goal"));
  useEffect(() => {
    if (sel == null || shown.some((x) => x.seq === sel)) return;
    setTeam("both");
    setGoalsOnly(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel]);
  const c = shown.find((x) => x.seq === sel) ?? null;
  const k = c ? shown.indexOf(c) : -1;
  const goalOf = (x: StackChance) => s.goals.find((g) => g.seq === x.seq) ?? null;
  const tallies = { home: tallyOf(s, "home"), away: tallyOf(s, "away") };
  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <div role="radiogroup" aria-label={t("match.shots.filter")} className="mx-seg">
          {(["both", "home", "away"] as const).map((v) => (
            <button key={v} type="button" role="radio" aria-checked={team === v} onClick={() => { setTeam(v); onSel(null); }} className="rc-press">
              {v === "both" ? t("match.shots.both") : club(meta, v)}
            </button>
          ))}
        </div>
        <div className="mx-seg">
          <button type="button" aria-pressed={goalsOnly} onClick={() => { setGoalsOnly(!goalsOnly); onSel(null); }} className="rc-press">{t("match.shots.goalsOnly")}</button>
        </div>
      </div>
      <div id="shot-map" className="mx-tray mt-5 scroll-mt-[calc(var(--header-h)+76px)]">
        <div className="mx-core grid gap-0 overflow-hidden lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="p-3 sm:p-5">
            <div className="flex items-center justify-between gap-3 px-1 pb-2 text-[13px] font-semibold">
              <span style={{ color: COL.away }}>← {t("match.shots.attack", { team: club(meta, "away") })}</span>
              <span className="text-right" style={{ color: COL.home }}>{t("match.shots.attack", { team: club(meta, "home") })} →</span>
            </div>
            <Pitch s={s} shown={shown} c={c} onPick={(seq) => onSel(seq === sel ? null : seq)} name={n.short} label={t("match.shots.label", { home: club(meta, "home"), away: club(meta, "away") })} />
          </div>
          <aside aria-live="polite" className="border-t border-white/10 p-5 lg:border-l lg:border-t-0">
            {c ? (
              <>
                <p className="flex flex-wrap items-center gap-2 text-[13px] text-chalk-faint">
                  <i aria-hidden className="block h-2.5 w-2.5 rounded-full" style={{ background: COL[c.side] }} />
                  {club(meta, c.side)}
                  <span className={`mx-chip ${c.outcome === "goal" ? "is-lime" : ""}`}>{t(`match.shots.outcome.${c.outcome}`)}</span>
                </p>
                <p className="mt-3 font-display text-[24px] font-extrabold leading-tight text-chalk">
                  <span className="tabular-nums">{minuteOf(s, c.s)}</span> {n.full(c.shooter)}
                </p>
                <p className="mt-4 text-[14px] text-chalk-dim">{t("match.shots.chance", { p: pct(c.xg) })}</p>
                <span className="mx-bar mt-2"><i style={{ width: `${Math.max(2, c.xg * 100)}%` }} /></span>
                <p className="mt-4 text-[14px] leading-relaxed text-chalk-dim">
                  {t("match.shots.from", { d: Math.round(c.d) })} · {t("match.shots.blockers", { count: c.blockers })}
                </p>
                {c.assist && <p className="mt-1 text-[14px] text-chalk-dim">{t("match.shots.setUp", { name: n.full(c.assist) })}</p>}
                {depth === "expert" && <p className="mt-3 text-[12.5px] tabular-nums text-chalk-faint">{t("match.shots.expert", { xg: c.xg.toFixed(2), angle: c.angle, s: c.build_up_s })}</p>}
                <div className="mt-5 flex flex-wrap gap-2">
                  <button type="button" className="mx-small rc-press" disabled={k <= 0} onClick={() => onSel(shown[k - 1].seq)}>← {t("match.shots.prev")}</button>
                  <button type="button" className="mx-small rc-press" disabled={k >= shown.length - 1} onClick={() => onSel(shown[k + 1].seq)}>{t("match.shots.next")} →</button>
                  <button type="button" className="mx-small rc-press" onClick={() => onSel(null)}>{t("match.shots.close")}</button>
                </div>
                {goalOf(c) && (
                  <a href={autopsyHref(s, goalOf(c)!)} className="mx-solid rc-press mt-5">
                    {t("match.shots.open")}
                    <span aria-hidden><Arrow /></span>
                  </a>
                )}
              </>
            ) : (
              <>
                <div className="grid gap-4">
                  {SIDES.map((side) => (
                    <div key={side} className="flex items-baseline justify-between gap-3">
                      <span className="inline-flex items-center gap-2 text-[15px] font-semibold text-chalk">
                        <i aria-hidden className="block h-2.5 w-2.5 rounded-full" style={{ background: COL[side] }} />
                        {club(meta, side)}
                      </span>
                      <span className="text-[13px] tabular-nums text-chalk-dim">{t("match.shots.tally", { shots: tallies[side].shots, goals: tallies[side].goals })}</span>
                    </div>
                  ))}
                </div>
                <p className="mt-5 border-t border-white/10 pt-5 text-[14px] leading-relaxed text-chalk-dim">{t("match.shots.key")}</p>
                <p className="mt-3 text-[14px] leading-relaxed text-chalk-faint">{t("match.shots.pick")}</p>
              </>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}

/** The pitch, each team's shots at the end it attacks (home right, away left); a picked shot
 *  stands its 22 players up, the shooter ringed, an arrow to goal. */
function Pitch({ s, shown, c, onPick, name, label }: { s: Stacks; shown: StackChance[]; c: StackChance | null; onPick(seq: number): void; name(id: string): string; label: string }) {
  const line = { fill: "none", stroke: "rgba(255,255,255,0.3)", strokeWidth: 0.32 };
  const sv = ([x, y]: XY): XY => [x, 68 - y];
  const idOf = (i: number) => (i < 11 ? `H${i + 1}` : `A${i - 10}`);
  const f = c ? facing(c) : null;
  return (
    <svg viewBox="-4 -3 113 74" className="mx-svg block w-full" role="img" aria-label={label}>
      <rect x="0" y="0" width="105" height="68" rx="0.6" fill="rgba(255,255,255,0.025)" {...{ stroke: line.stroke, strokeWidth: line.strokeWidth }} />
      <line x1="52.5" y1="0" x2="52.5" y2="68" {...line} />
      <circle cx="52.5" cy="34" r="9.15" {...line} />
      <circle cx="52.5" cy="34" r="0.4" fill="rgba(255,255,255,0.4)" />
      {[0, 1].map((e) => {
        const X = (v: number) => (e ? 105 - v : v);
        const a = Math.acos(5.5 / 9.15);
        const arc = e
          ? `M ${X(11) - 9.15 * Math.cos(a)} ${34 - 9.15 * Math.sin(a)} A 9.15 9.15 0 0 0 ${X(11) - 9.15 * Math.cos(a)} ${34 + 9.15 * Math.sin(a)}`
          : `M ${X(11) + 9.15 * Math.cos(a)} ${34 - 9.15 * Math.sin(a)} A 9.15 9.15 0 0 1 ${X(11) + 9.15 * Math.cos(a)} ${34 + 9.15 * Math.sin(a)}`;
        return (
          <g key={e}>
            <rect x={Math.min(X(0), X(16.5))} y="13.84" width="16.5" height="40.32" {...line} />
            <rect x={Math.min(X(0), X(5.5))} y="24.84" width="5.5" height="18.32" {...line} />
            <path d={arc} {...line} />
            <circle cx={X(11)} cy="34" r="0.35" fill="rgba(255,255,255,0.4)" />
            <rect x={e ? 105 : -1.6} y="30.34" width="1.6" height="7.32" fill="rgba(255,255,255,0.12)" stroke="rgba(255,255,255,0.55)" strokeWidth="0.3" />
          </g>
        );
      })}
      {/* a picked shot: everyone where they stood */}
      {c && f && (
        <g>
          {f.pos.map((p, i) => {
            const [x, y] = sv(p);
            const shooter = idOf(i) === c.slot;
            return (
              <circle key={i} cx={x} cy={y} r={shooter ? 1.55 : 1.05} fill={i < 11 ? COL.home : COL.away} stroke={shooter ? "rgb(var(--flare))" : "#06104f"} strokeWidth={shooter ? 0.5 : 0.3} opacity={shooter ? 1 : 0.85} />
            );
          })}
          {(() => {
            const [bx, by] = sv(f.ball), gx = c.side === "home" ? 104.6 : 0.4;
            return (
              <g>
                <line x1={bx} y1={by} x2={gx} y2={34} stroke="rgb(var(--flare))" strokeWidth="0.45" strokeDasharray="1.1 0.7" />
                <circle cx={bx} cy={by} r="0.75" fill="#ffb24d" stroke="#06104f" strokeWidth="0.25" />
                <text x={bx} y={by - 2.6} textAnchor="middle" fontSize="2.4" fontWeight="700" fill="rgb(var(--flare))" stroke="#06104f" strokeWidth="0.55" paintOrder="stroke">{name(c.shooter)}</text>
              </g>
            );
          })()}
        </g>
      )}
      {/* every shot where it was taken */}
      {shown.map((x) => {
        const [cx, cy] = sv(facing(x).ball);
        const r = 0.8 + Math.sqrt(x.xg) * 2.3;
        const on = c?.seq === x.seq, goal = x.outcome === "goal";
        return (
          <g
            key={x.seq}
            className="mx-hit"
            role="button"
            tabIndex={0}
            aria-label={`${matchMinute(x.s, s.half_s)} ${name(x.shooter)}`}
            aria-pressed={on}
            onClick={() => onPick(x.seq)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onPick(x.seq);
              }
            }}
            opacity={c && !on ? 0.2 : 1}
          >
            <circle cx={cx} cy={cy} r={Math.max(r, 2.6)} fill="transparent" />
            <circle className="mx-ring" cx={cx} cy={cy} r={r} fill={goal ? COL[x.side] : "rgba(6,16,79,0.6)"} stroke={on ? "rgb(var(--flare))" : COL[x.side]} strokeWidth={on ? 0.6 : 0.4} />
          </g>
        );
      })}
    </svg>
  );
}

// -------------------------------------------------------------------------------- the numbers

function Numbers({ s, a, meta, depth }: { s: Stacks; a: Analysis | null; meta: MatchMeta | null; depth: Depth }) {
  const { t } = useTranslation();
  const h = tallyOf(s, "home"), w = tallyOf(s, "away");
  type Row = { k: string; hint?: string; hv: number; wv: number; fmt(v: number): string; low?: boolean; expert?: boolean };
  const rows: Row[] = [
    ...(a ? [{ k: t("match.numbers.possession"), hv: a.teams.home.possession_pct, wv: a.teams.away.possession_pct, fmt: (v: number) => `${Math.round(v)}%` }] : []),
    { k: t("match.numbers.shots"), hv: h.shots, wv: w.shots, fmt: (v) => String(v) },
    { k: t("match.numbers.onTarget"), hv: h.on, wv: w.on, fmt: (v) => String(v) },
    { k: t("match.numbers.xg"), hint: t("match.numbers.xgHint"), hv: h.xg, wv: w.xg, fmt: (v) => v.toFixed(depth === "expert" ? 2 : 1) },
    ...(a
      ? [
          { k: t("match.numbers.passes"), hv: a.teams.home.pass_pct, wv: a.teams.away.pass_pct, fmt: (v: number) => `${Math.round(v)}%` },
          { k: t("match.numbers.tilt"), hv: a.teams.home.field_tilt_pct, wv: 100 - a.teams.home.field_tilt_pct, fmt: (v: number) => `${Math.round(v)}%`, expert: true },
          { k: t("match.numbers.ppda"), hint: t("match.numbers.ppdaHint"), hv: a.teams.home.ppda, wv: a.teams.away.ppda, fmt: (v: number) => v.toFixed(1), low: true, expert: true },
          { k: t("match.numbers.line"), hint: t("match.numbers.lineHint"), hv: a.shapes.home.out.lines.def, wv: a.shapes.away.out.lines.def, fmt: (v: number) => `${Math.round(v)} m`, expert: true },
        ]
      : []),
  ];
  const ref = useRef<HTMLDivElement>(null);
  const near = useNearViewport(ref, "-60px");
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
    <div className="mx-tray">
      <div ref={ref} className="mx-core p-5 sm:p-7">
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 pb-3 text-[14px] font-semibold">
          <span className="inline-flex items-center gap-2 text-chalk"><Badge club={meta?.home ?? null} size={22} />{club(meta, "home")}</span>
          <span />
          <span className="inline-flex items-center justify-end gap-2 text-right text-chalk">{club(meta, "away")}<Badge club={meta?.away ?? null} size={22} /></span>
        </div>
        {rows.filter((r) => !r.expert || depth === "expert").map((r) => {
          const tot = r.hv + r.wv || 1;
          const homeBetter = r.low ? r.hv < r.wv : r.hv > r.wv, awayBetter = r.low ? r.wv < r.hv : r.wv > r.hv;
          return (
            <div key={r.k} className="grid grid-cols-[64px_minmax(0,1fr)_64px] items-center gap-3 border-t border-white/10 py-3.5 sm:grid-cols-[90px_minmax(0,1fr)_90px]">
              <span className={`font-display text-[20px] font-black tabular-nums sm:text-[24px] ${homeBetter ? "text-chalk" : "text-chalk-faint"}`}>{r.fmt(r.hv)}</span>
              <span className="text-center">
                <span className="block text-[13.5px] font-semibold text-chalk">{r.k}</span>
                {r.hint && <span className="block text-[12px] text-chalk-faint">{r.hint}</span>}
                <span className="mx-auto mt-2 flex h-1.5 max-w-[280px] overflow-hidden rounded-full bg-white/10" aria-hidden>
                  <span className="transition-[width] duration-[1400ms] ease-out" style={{ width: near ? `${(r.hv / tot) * 100}%` : "50%", background: COL.home }} />
                  <span className="transition-[width] duration-[1400ms] ease-out" style={{ width: near ? `${(r.wv / tot) * 100}%` : "50%", background: COL.away }} />
                </span>
              </span>
              <span className={`text-right font-display text-[20px] font-black tabular-nums sm:text-[24px] ${awayBetter ? "text-chalk" : "text-chalk-faint"}`}>{r.fmt(r.wv)}</span>
            </div>
          );
        })}
      </div>
    </div>
    <InShort s={s} a={a} meta={meta} />
    </div>
  );
}

/** What the numbers say, in a few plain sentences worked out from them. */
function InShort({ s, a, meta }: { s: Stacks; a: Analysis | null; meta: MatchMeta | null }) {
  const { t } = useTranslation();
  const h = tallyOf(s, "home"), w = tallyOf(s, "away");
  const lines: string[] = [];
  if (a) {
    const hp = a.teams.home.possession_pct, wp = a.teams.away.possession_pct;
    if (Math.round(hp) !== Math.round(wp)) lines.push(t("match.short.moreBall", { team: club(meta, hp > wp ? "home" : "away"), p: Math.round(Math.max(hp, wp)) }));
  }
  if (h.xg.toFixed(1) !== w.xg.toFixed(1)) {
    const hi: Side = h.xg > w.xg ? "home" : "away";
    lines.push(t("match.short.betterChances", { team: club(meta, hi), a: Math.max(h.xg, w.xg).toFixed(1), b: Math.min(h.xg, w.xg).toFixed(1) }));
  }
  lines.push(h.on === w.on
    ? t("match.short.sameOn", { a: h.on })
    : t("match.short.moreOn", { team: club(meta, h.on > w.on ? "home" : "away"), a: Math.max(h.on, w.on), b: Math.min(h.on, w.on) }));
  const over = { home: h.goals - h.xg, away: w.goals - w.xg };
  const most: Side = over.home >= over.away ? "home" : "away", tm = most === "home" ? h : w;
  if (over.home > 0.5 && over.away > 0.5) lines.push(t("match.short.bothOver", { team: club(meta, most), g: tm.goals, x: tm.xg.toFixed(1) }));
  else for (const side of SIDES) {
    const tt = side === "home" ? h : w;
    if (Math.abs(over[side]) > 0.5) lines.push(t(over[side] > 0 ? "match.short.over" : "match.short.under", { team: club(meta, side), g: tt.goals, x: tt.xg.toFixed(1) }));
  }
  return (
    <div className="mx-tray">
      <div className="mx-core p-5 sm:p-7">
        <span className="mx-eyebrow"><i aria-hidden />{t("match.short.title")}</span>
        <ul className="mt-5 grid gap-4">
          {lines.map((x) => (
            <li key={x} className="grid grid-cols-[14px_minmax(0,1fr)] gap-3 text-[15.5px] leading-relaxed text-chalk">
              <i aria-hidden className="mt-[9px] block h-1.5 w-1.5 rounded-full bg-flare" />
              {x}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// -------------------------------------------------------------------------------- the players

const POS = ["GK", "RB", "RWB", "RCB", "CB", "LCB", "LB", "LWB", "DM", "CDM", "CM", "RM", "LM", "AM", "CAM", "RW", "LW", "SS", "CF", "ST"];

function Players({ s, meta, onShow }: { s: Stacks; meta: MatchMeta | null; onShow(seq: number): void }) {
  const { t } = useTranslation();
  const n = useNames(s);
  const [open, setOpen] = useState<string | null>(null);
  const rank = (id: string) => {
    const k = POS.indexOf(n.position(id));
    return k < 0 ? 99 : k;
  };
  const roster = (side: Side) => {
    const p = side === "home" ? "H" : "A";
    const starters = Array.from({ length: 11 }, (_, i) => `${p}${i + 1}`).sort((a, b) => rank(a) - rank(b));
    return { starters, subs: (s.subs ?? []).filter((x) => x.id[0] === p) };
  };
  const posWords = (code: string) => (code ? t(`match.players.pos.${code}`, { defaultValue: code }) : "");
  const counts = (id: string) => {
    const ms = s.moments[id] ?? [];
    return {
      goals: ms.filter((m) => m.kind === "goal").length,
      assists: ms.filter((m) => m.kind === "assist").length,
      blamed: new Set(ms.flatMap((m) => (m.kind === "mistake" ? [m.goal_id] : []))).size,
      lost: ms.filter((m) => m.kind === "turnover" && m.goal).length,
    };
  };
  const row = (id: string, side: Side, note?: string) => {
    const c = counts(id), ms = s.moments[id] ?? [], here = open === id, quiet = !ms.length;
    const chips = (
      <>
        {c.goals > 0 && <span className="mx-chip">{t("match.players.goals", { count: c.goals })}</span>}
        {c.assists > 0 && <span className="mx-chip">{t("match.players.assists", { count: c.assists })}</span>}
        {c.blamed > 0 && <span className="mx-chip is-lime">{t("match.players.blamed", { count: c.blamed })}</span>}
        {c.lost > 0 && <span className="mx-chip">{t("match.players.lost", { count: c.lost })}</span>}
      </>
    );
    return (
      <li key={id} className="border-t border-white/10 first:border-t-0">
        <button
          type="button"
          aria-expanded={here}
          disabled={quiet}
          onClick={() => setOpen(here ? null : id)}
          className={`mx-player rc-press grid w-full grid-cols-[34px_minmax(0,1fr)_auto] items-center gap-3 px-2 py-3 text-left ${quiet ? "cursor-default opacity-55" : ""}`}
        >
          <span className="grid h-[30px] w-[30px] place-items-center rounded-full text-[12px] font-bold tabular-nums text-[#06104f]" style={{ background: COL[side] }}>{n.number(id)}</span>
          <span className="min-w-0">
            <span className="block truncate text-[15px] font-semibold text-chalk">{n.full(id)}</span>
            <span className="block truncate text-[12px] text-chalk-faint">{[posWords(n.position(id)), note].filter(Boolean).join(" · ")}</span>
            {!quiet && <span className="mt-2 flex flex-wrap gap-1.5 sm:hidden">{chips}</span>}
          </span>
          <span className="flex flex-wrap items-center justify-end gap-1.5">
            <span className="hidden flex-wrap justify-end gap-1.5 sm:flex">{chips}</span>
            {!quiet && (
              <span aria-hidden className={`grid h-7 w-7 place-items-center rounded-full bg-white/[0.07] text-chalk-dim transition-transform duration-300 ${here ? "rotate-180" : ""}`}>
                <svg width="12" height="12" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </span>
            )}
          </span>
        </button>
        {here && (
          <ol className="grid gap-2 px-2 pb-4">
            {ms.map((m, k) => <MomentRow key={k} m={m} s={s} onShow={onShow} />)}
          </ol>
        )}
      </li>
    );
  };
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      {SIDES.map((side) => {
        const r = roster(side);
        return (
          <div key={side} className="mx-tray flex flex-col">
            <div className="mx-core flex-1 p-4 sm:p-5">
              <p className="flex items-center gap-2.5 px-2 pb-2 font-display text-[20px] font-extrabold text-chalk">
                <Badge club={meta?.[side] ?? null} size={26} />
                {club(meta, side)}
              </p>
              <p className="px-2 pt-2 text-[12px] font-semibold uppercase tracking-[0.14em] text-chalk-faint">{t("match.players.starters")}</p>
              <ul>
                {r.starters.map((id) => {
                  const sub = r.subs.find((x) => x.replaces === id);
                  return row(id, side, sub ? t("match.players.off", { min: minuteOf(s, sub.on_s) }) : undefined);
                })}
              </ul>
              {r.subs.length > 0 && (
                <>
                  <p className="px-2 pt-5 text-[12px] font-semibold uppercase tracking-[0.14em] text-chalk-faint">{t("match.players.subs")}</p>
                  <ul>{r.subs.map((x) => row(x.id, side, t("match.players.on", { min: minuteOf(s, x.on_s), name: n.short(x.replaces) })))}</ul>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function MomentRow({ m, s, onShow }: { m: Moment; s: Stacks; onShow(seq: number): void }) {
  const { t } = useTranslation();
  const n = useNames(s);
  let line = "", fix: string | null = null, lime = false;
  switch (m.kind) {
    case "goal":
      line = t("match.players.goal", { p: pct(m.xg), d: Math.round(m.d) });
      break;
    case "assist":
      line = t("match.players.assist", { name: n.short(m.to) });
      break;
    case "better":
      line = t("match.players.better", { name: n.full(m.to) });
      break;
    case "big_miss":
      line = t("match.players.big_miss", { p: pct(m.xg) });
      break;
    case "mistake":
      line = t("match.players.mistake", { what: mistakeWords(m.bug), min: minuteOf(s, m.goal_s), pct: m.blame_pct });
      fix = t("match.players.mistakeFix", { fixed: pct(m.fixed_goals / m.trials), base: pct(m.baseline_goals / m.trials) });
      lime = true;
      break;
    case "turnover":
      line = m.goal ? t("match.players.turnoverGoal") : t("match.players.turnover", { p: pct(m.xg) });
      break;
  }
  const seq = "seq" in m ? m.seq : null;
  return (
    <li className={`grid grid-cols-[58px_minmax(0,1fr)] gap-3 rounded-2xl p-3 ${lime ? "bg-flare/[0.07] shadow-[inset_0_0_0_1px_rgba(198,255,77,0.35)]" : "bg-white/[0.04] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]"}`}>
      <span className="font-display text-[20px] font-black leading-none tabular-nums text-chalk"><Min s={s} second={m.s} /></span>
      <div className="min-w-0">
        <p className="text-[14.5px] leading-snug text-chalk">{line}</p>
        {fix && <p className="mt-1 text-[13.5px] leading-snug text-flare">{fix}</p>}
        <div className="mt-2 flex flex-wrap gap-2">
          {seq != null && <button type="button" className="mx-small rc-press" onClick={() => onShow(seq)}>{t("match.players.show")}</button>}
          {m.kind === "mistake" && (
            <a href={pageHref("autopsy", { demo: SHOWCASE_MATCH, goal: m.goal_id })} className="mx-small is-lime rc-press">
              {t("match.players.open")} →
            </a>
          )}
        </div>
      </div>
    </li>
  );
}

// ------------------------------------------------------------------------------------- the end

function End({ s }: { s: Stacks }) {
  const { t } = useTranslation();
  const first = s.goals[0];
  if (!first) return null;
  return (
    <section className="mx-auto max-w-[1280px] px-4 pt-24 sm:px-8 sm:pt-32">
      <div className="mx-tray is-lime">
        <div className="mx-core flex flex-col items-start gap-5 p-6 sm:flex-row sm:items-center sm:justify-between sm:p-9">
          <div>
            <h2 className="font-display text-[clamp(26px,3.4vw,40px)] font-extrabold leading-tight text-chalk">{t("match.end.title")}</h2>
            <p className="mt-2 max-w-[52ch] text-[16px] leading-relaxed text-chalk-dim">{t("match.end.sub")}</p>
          </div>
          <a href={autopsyHref(s, first)} className="mx-solid rc-press shrink-0">
            {t("match.end.first")}
            <span aria-hidden><Arrow /></span>
          </a>
        </div>
      </div>
    </section>
  );
}
