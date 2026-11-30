import type { TFunction } from "i18next";
import { prevented, type Autopsy, type Suspect } from "./model";
import { goalType } from "./motion";
import { clock, stepsOf, trialRows, type Step } from "./stadium";

/**
 * The "Broadcast script" export: the autopsy as timed segments a studio can read over the
 * pictures, in the page's language, with the same words and numbers the page shows.
 */
const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.round(s % 60)).padStart(2, "0")}`;

export function broadcastScript(a: Autopsy, t: TFunction): string {
  const { lab } = a;
  const sur = (i: number) => lab.names[i].split(" ").slice(-1)[0];
  const [home, away] = [lab.clubs[0].name, lab.clubs[1].name];
  const steps = stepsOf(a);
  let at = 0;
  const out: string[] = [
    t("autopsy.script.head"),
    t("autopsy.script.match", { home, away, n: a.dossier.meeting, clock: clock(lab, a.goalS) }),
    "",
  ];
  const seg = (st: Step, key: string, lines: string[]) => {
    out.push(`[${mmss(at)}–${mmss(at + st.dur)}] ${t(`autopsy.script.seg.${key}`)}`, ...lines.filter(Boolean), "");
    at += st.dur;
  };
  for (const st of steps) {
    if (st.beat === "goal") {
      seg(st, "goal", [
        t("autopsy.script.goal", { clock: clock(lab, a.goalS), scorer: lab.names[a.scorer], team: lab.clubs[a.att].name, score: t("autopsy.goal.score", { home, away, h: a.score[0], a: a.score[1] }) }),
        t("autopsy.script.replay"),
      ]);
    } else if (st.beat === "mistake" && a.kind === "traced") {
      const m = a.mistakes[st.k];
      seg(st, "mistake", [t(mistakeTitleKey(m.x), { name: lab.names[m.x.player], m: m.x.behind.toFixed(1), ...whoOf(a, m.x) }), betterLine(a, st.k, t), t(byKind(m.x, "autopsy.mistake.x"), { base: m.x.base, fixed: m.x.fixed })]);
    } else if (st.beat === "trial" && a.kind === "traced") {
      const c = a.j.culprit;
      seg(st, "trial", [
        t("autopsy.trial.title"),
        `${t("autopsy.trial.asPlayed")}: ${t("autopsy.trial.count", { g: c.base, n: c.trials })}`,
        ...trialRows(a).map((x) => `${t(byKind(x, "autopsy.trial.fixed"), { name: sur(x.player) })}: ${t("autopsy.trial.count", { g: x.fixed, n: x.trials })}`),
        t("autopsy.trial.line"),
        c.base < c.trials ? t("autopsy.trial.whyBase") : "",
        trialRows(a).some(isEstimate) ? t("autopsy.trial.estimate") : "",
      ]);
    } else if (st.beat === "verdict" && a.kind === "traced") {
      const c = a.j.culprit, v = verdictVars(a);
      seg(st, "verdict", [
        t(verdictTitleKey(c), v),
        shareLine(a, t),
        t(why1Key(a, c), v),
        t(c.offside && c.fixed === 0 ? "autopsy.verdict.why2" : byKind(c, "autopsy.verdict.why2Count"), v),
        `${t("autopsy.verdict.formula")}: ${t("autopsy.verdict.formulaX", v)}`,
      ]);
    } else if (st.beat === "fix" && a.kind === "traced") {
      const v = verdictVars(a);
      seg(st, "fix", [a.j.culprit.offside ? t("autopsy.verdict.fix", v) : fixLine(a, t)]);
    } else if (st.beat === "honest") {
      seg(st, "verdict", honestLines(a, t));
    } else at += st.dur;
  }
  return out.join("\n");
}

/** the i18n key for this kind of mistake: each kind but a line mistake has its own wording ("...Lost") */
const SUFFIX: Record<Suspect["kind"], string> = { line: "", runner: "Lost", collision: "Collision", foul: "Foul", duel: "Duel" };
export const byKind = (x: Suspect, key: string) => `${key}${SUFFIX[x.kind]}`;

/** a lost duel's fix is not replayed: its share of goals stopped is the analyst's estimate (the
 * goal's footage spec), so every place it shows says so */
export const isEstimate = (x: Suspect) => x.kind === "duel";

/** "lost him, 1.4 m away" doesn't read as a mistake: closer than this, he let him get goal-side */
const CLOSE_M = 2.5;
const close = (x: Suspect) => x.kind === "runner" && x.behind < CLOSE_M;

/** a corner or a free kick: no build-up to watch, and nobody is offside from the kick itself */
export const isSetPiece = (a: Autopsy) => ["corner", "freeKick", "setPiece"].includes(goalType(a.chance?.honest?.kind));

export const mistakeTitleKey = (x: Suspect) => (close(x) ? "autopsy.mistake.titleLostClose" : byKind(x, "autopsy.mistake.title"));

export function why1Key(a: Autopsy, c: Suspect) {
  if (close(c)) return "autopsy.verdict.why1LostClose";
  if (c.kind === "line" && isSetPiece(a)) return "autopsy.verdict.why1SetPiece";
  return byKind(c, "autopsy.verdict.why1");
}

export const verdictTitleKey = (c: Suspect) => (isEstimate(c) ? "autopsy.verdict.titleEst" : "autopsy.verdict.title");

/** the share of the blame, said second: among the fixes, not of the goal */
export function shareLine(a: Autopsy & { kind: "traced" }, t: TFunction) {
  const v = verdictVars(a);
  const found = a.mistakes.filter((m) => prevented(m.x) > 0).length;
  return t(found < 2 ? "autopsy.verdict.shareOnly" : "autopsy.verdict.share", v);
}

/** the fix, led by what it does: the replay shown, then how often it still scores */
export function fixLine(a: Autopsy & { kind: "traced" }, t: TFunction) {
  const c = a.j.culprit, v = verdictVars(a);
  if (c.offside) return t("autopsy.fix.body", { ...v, m: v.by });
  return t(c.kind === "line" ? "autopsy.fix.bodyOpen" : byKind(c, "autopsy.fix.body"), v);
}

/** one row of "every mistake, fixed one at a time" */
export function fixRow(a: Autopsy & { kind: "traced" }, x: Suspect, t: TFunction) {
  const fix = t(byKind(x, "autopsy.trial.fixed"), { name: a.lab.names[x.player].split(" ").slice(-1)[0] });
  return t(isEstimate(x) ? "autopsy.fix.rowDuel" : "autopsy.fix.row", { fix, p: Math.round(x.blame), fixed: x.fixed, base: x.base, stop: stopPct(x) });
}

/** how many of the goals as played the fix stops, in percent */
export const stopPct = (x: { base: number; fixed: number }) => Math.round((100 * prevented(x)) / Math.max(x.base, 1));

/** surname of the attacker a marker lost, or "" for a line mistake */
export function runnerOf(a: Autopsy, x: Suspect) {
  return x.runner == null ? "" : a.lab.names[x.runner].split(" ").slice(-1)[0];
}

/** the other players a mistake names: the attacker, the team-mate he collided with, and the
 * chance a foul gave away (xG before it) */
export function whoOf(a: Autopsy, x: Suspect) {
  return { runner: runnerOf(a, x), mate: x.partner == null ? "" : a.lab.names[x.partner].split(" ").slice(-1)[0], xg: x.behind.toFixed(2) };
}

export function verdictVars(a: Autopsy & { kind: "traced" }) {
  const c = a.j.culprit, sur = (i: number) => a.lab.names[i].split(" ").slice(-1)[0];
  return {
    name: sur(c.player), p: Math.round(c.blame), stop: stopPct(c), m: c.behind.toFixed(1), clock: clock(a.lab, c.second), runner: runnerOf(a, c),
    receiver: c.offside ? sur(c.offside.player) : sur(a.scorer), base: c.base, fixed: c.fixed,
    mine: prevented(c), total: a.total,
    by: c.offside ? c.offside.by.toFixed(1) : "",
    mate: c.partner == null ? "" : sur(c.partner),
    xg: c.behind.toFixed(2),
  };
}

/** what holding the line does at mistake k, from the 200-run counts (and the recorded run when it ends offside) */
export function betterLine(a: Autopsy & { kind: "traced" }, k: number, t: TFunction) {
  const x = a.mistakes[k].x, sur = (i: number) => a.lab.names[i].split(" ").slice(-1)[0];
  if (x === a.j.culprit && x.offside && x.fixed === 0) return t("autopsy.mistake.offside", { receiver: sur(x.offside.player) });
  const p = prevented(x);
  return p > 0 ? t(byKind(x, "autopsy.mistake.stops"), { p, base: x.base, ...whoOf(a, x) }) : t(byKind(x, "autopsy.mistake.nothing"), whoOf(a, x));
}

export function honestLines(a: Autopsy, t: TFunction) {
  const c = a.chance;
  if (!c) return [t("autopsy.honest.title"), t("autopsy.honest.lineNoChance")];
  const pen = c.honest?.penalty;
  if (pen) {
    return [
      t("autopsy.honest.penaltyTitle", { by: pen.by, on: pen.on }),
      t("autopsy.honest.penaltyLine", {
        clock: clock(a.lab, pen.second ?? a.goalS), before: (pen.xg_before ?? 0).toFixed(2), after: c.xg.toFixed(2),
        scorer: a.lab.names[a.scorer].split(" ").slice(-1)[0],
      }),
    ];
  }
  const off = c.honest?.offside;
  if (off) {
    const sur = (id: string) => a.lab.names[(id[0] === "H" ? 0 : 11) + Number(id.slice(1)) - 1].split(" ").slice(-1)[0];
    return [
      t("autopsy.honest.offsideTitle"),
      t("autopsy.honest.offsideLine", { receiver: sur(off.receiver_id), passer: sur(off.passer_id), m: off.by_m.toFixed(1), clock: clock(a.lab, off.second) }),
    ];
  }
  const tested = c.honest?.tested, deflected = c.honest?.deflected_off;
  return [
    t("autopsy.honest.title"),
    deflected
      ? t("autopsy.honest.lineDeflected", { xg: c.xg.toFixed(2), d: c.distance_m.toFixed(1), by: deflected })
      : t("autopsy.honest.line", { xg: c.xg.toFixed(2), d: c.distance_m.toFixed(1) }),
    t("autopsy.honest.x", { n: c.nearest_m.toFixed(1), b: c.blockers }),
    ...(tested ? [t(`autopsy.honest.tested${tested.base >= tested.trials ? "All" : ""}${tested.n_tested === 1 ? "One" : ""}`, { base: tested.base })] : []),
  ];
}
