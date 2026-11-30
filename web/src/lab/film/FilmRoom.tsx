import i18n from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "../autopsy/autopsy.css";
import "./film.css";

/**
 * Film room: a goal told on its own broadcast footage, slowed into each mistake, frozen, with the
 * analysis drawn on the real picture (tools/film.py renders the clips). Nothing here is a
 * reconstruction: where the players were is the footage itself. The blame shares come from the
 * same replay engine as the 3D model.
 */
export type Film = {
  goal_id: string;
  scorer: string;
  minute?: string;
  attack: string;
  defence: string;
  names: Record<string, string>;
  steps: { id: string; video: string; poster: string; seconds: number; who?: string; kind: "move" | "mistake" | "verdict"; moved?: boolean }[];
  shares: { player_id: string; kind: string; share: number; stops: number; trials: number; estimate: number | null; runner?: string }[];
};

export type FilmChip = { id: string; clock: string; name: string; traced: boolean };

const surname = (name = "") => name.split(" ").slice(-1)[0];

const en = {
  eyebrow: "Film room",
  model: "3D model",
  modelHint: "The engine's 3D reconstruction of this goal",
  film: "Film",
  filmHint: "The goal on the broadcast footage, with the analysis drawn on it",
  stage: "Broadcast footage of the goal with the analysis drawn on it",
  move: { k: "The goal, as it happened", title: "{{scorer}} scores, {{minute}}.", body: "Watch it once at full speed. Then the film stops at each {{def}} mistake that let it happen." },
  mistake: {
    k: "Mistake {{i}} of {{n}} · {{p}}% of the blame",
    DUEL_LOST: { title: "{{name}} loses the ball to {{runner}}.", body: "Win it and the move dies about {{chance}}% of the time. That figure is an analyst's estimate, not a replay count." },
    MARKING_LOST: { title: "{{name}} lets {{runner}} go.", body: "{{runner}} gets goal-side and {{name}} never closes the gap. Staying tight stops {{stops}} of {{trials}} replays of this move." },
    other: { title: "{{name}}'s mistake.", body: "Fixing it stops {{stops}} of {{trials}} replays of this move." },
  },
  verdict: { k: "The verdict", title: "Most of the blame: {{name}}.", body: "Each share is how much of the goal fixing that one mistake would undo, compared with the others.", est: "estimate" },
  legend: { fault: "mistake", runner: "attacker", ball: "ball", should: "where he should be" },
  should: "The green figure is {{name}} moved to where he should have been.",
  source: "Broadcast footage, slowed and annotated. Who did what is the analyst's call; the shares come from the replay engine.",
  back: "Back",
  next: "Next",
  play: "Play",
  pause: "Pause",
  again: "Watch again",
  steps: "Film steps",
  goalsLabel: "Goals in this match",
};
type Dict = typeof en;

const hi: Dict = {
  eyebrow: "फ़िल्म रूम",
  model: "3D मॉडल",
  modelHint: "इस गोल का इंजन वाला 3D पुनर्निर्माण",
  film: "फ़िल्म",
  filmHint: "प्रसारण फ़ुटेज पर गोल, विश्लेषण उसी पर बना हुआ",
  stage: "गोल का प्रसारण फ़ुटेज, उस पर विश्लेषण बना हुआ",
  move: { k: "गोल, जैसा हुआ", title: "{{scorer}} का गोल, {{minute}}.", body: "एक बार पूरी रफ़्तार से देखिए। फिर फ़िल्म {{def}} की हर उस ग़लती पर रुकेगी जिससे गोल हुआ।" },
  mistake: {
    k: "ग़लती {{i}} / {{n}} · {{p}}% दोष",
    DUEL_LOST: { title: "{{name}} गेंद {{runner}} से हार जाते हैं।", body: "गेंद जीतते तो लगभग {{chance}}% बार मूव वहीं ख़त्म होता। यह विश्लेषक का अनुमान है, रीप्ले की गिनती नहीं।" },
    MARKING_LOST: { title: "{{name}} {{runner}} को छोड़ देते हैं।", body: "{{runner}} गोल की ओर आगे निकल जाते हैं और {{name}} दूरी कम नहीं करते। साथ रहते तो इस मूव के {{trials}} में से {{stops}} रीप्ले रुकते।" },
    other: { title: "{{name}} की ग़लती।", body: "इसे ठीक करने से इस मूव के {{trials}} में से {{stops}} रीप्ले रुकते हैं।" },
  },
  verdict: { k: "फ़ैसला", title: "सबसे ज़्यादा दोष: {{name}}.", body: "हर हिस्सा बताता है कि सिर्फ़ वह एक ग़लती ठीक करने से गोल कितना टलता, बाक़ियों के मुक़ाबले।", est: "अनुमान" },
  legend: { fault: "ग़लती", runner: "हमलावर", ball: "गेंद", should: "जहाँ होना चाहिए" },
  should: "हरा खिलाड़ी {{name}} हैं, उस जगह पर जहाँ उन्हें होना चाहिए था।",
  source: "प्रसारण फ़ुटेज, धीमा करके और निशान लगाकर। किसने क्या किया, यह विश्लेषक का फ़ैसला है; हिस्से रीप्ले इंजन से आते हैं।",
  back: "पीछे",
  next: "आगे",
  play: "चलाएँ",
  pause: "रोकें",
  again: "फिर देखें",
  steps: "फ़िल्म के चरण",
  goalsLabel: "इस मैच के गोल",
};

const es: Dict = {
  eyebrow: "Sala de vídeo",
  model: "Modelo 3D",
  modelHint: "La reconstrucción 3D del motor para este gol",
  film: "Vídeo",
  filmHint: "El gol en las imágenes de la retransmisión, con el análisis dibujado encima",
  stage: "Imágenes del gol con el análisis dibujado encima",
  move: { k: "El gol, tal como fue", title: "Gol de {{scorer}}, {{minute}}.", body: "Míralo una vez a velocidad real. Después el vídeo se detiene en cada error de {{def}} que lo permitió." },
  mistake: {
    k: "Error {{i}} de {{n}} · {{p}}% de la culpa",
    DUEL_LOST: { title: "{{name}} pierde el balón ante {{runner}}.", body: "Si lo gana, la jugada muere en torno al {{chance}}% de las veces. Es una estimación del analista, no un recuento de repeticiones." },
    MARKING_LOST: { title: "{{name}} deja ir a {{runner}}.", body: "{{runner}} gana la posición y {{name}} nunca cierra la distancia. Pegado a él se evitan {{stops}} de {{trials}} repeticiones de la jugada." },
    other: { title: "El error de {{name}}.", body: "Corregirlo evita {{stops}} de {{trials}} repeticiones de la jugada." },
  },
  verdict: { k: "El veredicto", title: "La mayor parte de la culpa: {{name}}.", body: "Cada parte es cuánto del gol se evitaría corrigiendo solo ese error, frente a los demás.", est: "estimación" },
  legend: { fault: "error", runner: "atacante", ball: "balón", should: "dónde debía estar" },
  should: "La figura verde es {{name}} movido a donde debía estar.",
  source: "Imágenes de la retransmisión, ralentizadas y anotadas. Quién hizo qué es criterio del analista; las partes salen del motor de repeticiones.",
  back: "Atrás",
  next: "Siguiente",
  play: "Reproducir",
  pause: "Pausa",
  again: "Ver otra vez",
  steps: "Pasos del vídeo",
  goalsLabel: "Goles de este partido",
};

let registered = false;
function registerFilmWords() {
  if (registered) return;
  registered = true;
  for (const [lng, d] of [["en", en], ["hi", hi], ["es", es]] as const) i18n.addResourceBundle(lng, "translation", { film: d }, true, true);
}
registerFilmWords();

export function FilmRoom({ film, base, chips, current, onGoal, onModel, matchLine }: {
  film: Film;
  base: string;
  chips: FilmChip[];
  current: string;
  onGoal: (id: string) => void;
  onModel: () => void;
  matchLine: string;
}) {
  const { t } = useTranslation();
  const [n, setN] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [done, setDone] = useState(false);
  const [progress, setProgress] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const step = film.steps[n];
  const name = (id?: string) => surname(film.names[id ?? ""] ?? id);
  const mistakes = film.steps.filter((s) => s.kind === "mistake");
  const shareOf = (id?: string) => film.shares.find((s) => s.player_id === id);
  const top = [...film.shares].sort((a, b) => b.share - a.share)[0];

  const goTo = useCallback((i: number) => {
    const k = Math.max(0, Math.min(film.steps.length - 1, i));
    setN(k);
    setDone(false);
    setProgress(0);
  }, [film.steps.length]);

  // a new step loads its clip and plays it if the film is playing
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.currentTime = 0;
    if (playing) v.play().catch(() => setPlaying(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n]);

  const toggle = () => {
    const v = video.current;
    if (!v) return;
    if (done) {
      setDone(false);
      setPlaying(true);
      goTo(0);
      return;
    }
    if (playing) { v.pause(); setPlaying(false); }
    else { v.play().catch(() => undefined); setPlaying(true); }
  };

  const ended = () => {
    if (!playing) return;
    if (n < film.steps.length - 1) goTo(n + 1);
    else { setPlaying(false); setDone(true); }
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select")) return;
      if (e.key === "ArrowRight") goTo(n + 1);
      else if (e.key === "ArrowLeft") goTo(n - 1);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [n, goTo]);

  const total = film.steps.reduce((x, s) => x + s.seconds, 0);
  const label = (s: Film["steps"][number]) => (s.kind === "move" ? t("film.move.k") : s.kind === "verdict" ? t("film.verdict.k") : name(s.who));

  return (
    <div className="film-room absolute inset-0">
      <div className="film-screen">
        <video
          key={step.id}
          ref={video}
          src={`${base}${step.video}`}
          poster={`${base}${step.poster}`}
          muted
          playsInline
          autoPlay={playing}
          preload="auto"
          aria-label={t("film.stage")}
          onEnded={ended}
          onTimeUpdate={(e) => setProgress(e.currentTarget.currentTime / (e.currentTarget.duration || step.seconds))}
        />
      </div>

      <header className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-3 bg-gradient-to-b from-[#04060f]/90 via-[#04060f]/40 to-transparent px-4 pb-10 pt-3 sm:px-6 sm:pt-4">
        <div className="pointer-events-auto min-w-0">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="autopsy-eyebrow"><i aria-hidden />{t("film.eyebrow")}</span>
            <p className="hidden truncate text-[13px] font-medium text-chalk-dim sm:block">{matchLine}</p>
          </div>
          {chips.length > 1 && (
            <div role="group" aria-label={t("film.goalsLabel")} className="autopsy-chips -mx-1 mt-2.5 flex max-w-[calc(100vw-32px)] gap-1.5 overflow-x-auto px-1 py-0.5 sm:max-w-[calc(100vw-360px)]">
              {chips.map((g) => (
                <button key={g.id} type="button" aria-pressed={g.id === current} onClick={() => g.id !== current && onGoal(g.id)} className="autopsy-chip rc-press">
                  <i aria-hidden className={g.traced ? "is-traced" : ""} />
                  <span className="tabular-nums">{g.clock}</span>
                  <span className="font-semibold">{g.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="pointer-events-auto flex shrink-0 items-center gap-2">
          <div role="radiogroup" className="film-mode">
            <button type="button" role="radio" aria-checked="true" title={t("film.filmHint")}>{t("film.film")}</button>
            <button type="button" role="radio" aria-checked="false" title={t("film.modelHint")} onClick={onModel}>{t("film.model")}</button>
          </div>
          <button type="button" onClick={toggle} className="autopsy-play rc-press">
            <span>{done ? t("film.again") : playing ? t("film.pause") : t("film.play")}</span>
          </button>
        </div>
      </header>

      <article key={step.id} aria-live="polite" className="autopsy-card film-card">
        <div className="autopsy-shell flex min-h-0 flex-col">
          <div className="autopsy-core relative min-h-0 overflow-y-auto px-5 pb-4 pt-4 sm:px-6 sm:pb-5 sm:pt-5">
            <span aria-hidden className="autopsy-count">{String(n + 1).padStart(2, "0")}<b>/</b>{String(film.steps.length).padStart(2, "0")}</span>
            <StepCopy />
            <p className="film-legend" aria-hidden>
              <span><i className="is-fault" />{t("film.legend.fault")}</span>
              <span><i className="is-runner" />{t("film.legend.runner")}</span>
              <span><i className="is-ball" />{t("film.legend.ball")}</span>
              {step.moved && <span><i className="is-should" />{t("film.legend.should")}</span>}
            </p>
            <p className="mt-3 border-t border-white/[0.08] pt-3 text-[11.5px] leading-relaxed text-chalk-faint">{t("film.source")}</p>
          </div>
        </div>
      </article>

      <nav aria-label={t("film.steps")} className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-b from-transparent to-[#04060f]/85 px-3 pb-3 pt-6 sm:px-6 sm:pb-4">
        <div className="autopsy-dock pointer-events-auto flex items-center gap-2 sm:gap-3">
          <button type="button" onClick={() => goTo(n - 1)} disabled={n === 0} aria-label={t("film.back")} className="autopsy-step rc-press">
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          <ol className="flex min-w-0 flex-1 gap-1.5 sm:gap-2">
            {film.steps.map((s, i) => {
              const fill = i < n ? 1 : i === n ? progress : 0;
              return (
                <li key={s.id} className="min-w-0" style={{ flex: `${Math.max(s.seconds, total * 0.1)} 1 0` }}>
                  <button type="button" onClick={() => goTo(i)} aria-label={label(s)} aria-current={i === n ? "step" : undefined} className={`autopsy-seg ${i === n ? "is-here" : i < n ? "is-done" : ""}`}>
                    <span className="hidden truncate md:block">{label(s)}</span>
                    <span className="autopsy-track"><i className={s.kind !== "move" ? "is-lime" : ""} style={{ transform: `scaleX(${fill})` }} /></span>
                  </button>
                </li>
              );
            })}
          </ol>
          <button type="button" onClick={() => goTo(n + 1)} disabled={n === film.steps.length - 1} aria-label={t("film.next")} className="autopsy-step rc-press">
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden><path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </div>
      </nav>
    </div>
  );

  function StepCopy() {
    const Kicker = ({ children }: { children: React.ReactNode }) => <p className="autopsy-kicker">{children}</p>;
    const Title = ({ children }: { children: React.ReactNode }) => (
      <h2 className="mt-3 text-balance font-display text-[22px] font-black leading-[1.04] tracking-display [font-stretch:118%] sm:text-[27px]">{children}</h2>
    );
    const Line = ({ children }: { children: React.ReactNode }) => <p className="mt-2.5 text-[15px] leading-[1.5] text-chalk-dim">{children}</p>;
    if (step.kind === "move") {
      return (
        <>
          <Kicker>{t("film.move.k")}</Kicker>
          <Title>{t("film.move.title", { scorer: film.names[film.scorer], minute: film.minute ?? "" })}</Title>
          <Line>{t("film.move.body", { def: film.defence })}</Line>
        </>
      );
    }
    if (step.kind === "mistake") {
      const s = shareOf(step.who);
      const kind = s && (s.kind === "DUEL_LOST" || s.kind === "MARKING_LOST") ? s.kind : "other";
      const vars = { name: name(step.who), runner: name(s?.runner), chance: s?.estimate ?? 0, stops: s?.stops ?? 0, trials: s?.trials ?? 200 };
      return (
        <>
          <Kicker>{t("film.mistake.k", { i: mistakes.indexOf(step) + 1, n: mistakes.length, p: s?.share ?? 0 })}</Kicker>
          <Title>{t(`film.mistake.${kind}.title`, vars)}</Title>
          <Line>{t(`film.mistake.${kind}.body`, vars)}</Line>
          {step.moved && <Line>{t("film.should", { name: vars.name })}</Line>}
        </>
      );
    }
    return (
      <>
        <Kicker>{t("film.verdict.k")}</Kicker>
        <Title>{t("film.verdict.title", { name: name(top?.player_id) })}</Title>
        <ul className="film-shares">
          {[...film.shares].sort((a, b) => b.share - a.share).map((s) => (
            <li key={s.player_id}>
              <span className="film-share-name">{name(s.player_id)}{s.estimate != null && <em>{t("film.verdict.est")}</em>}</span>
              <span className="film-share-bar"><i className={s.estimate != null ? "is-est" : ""} style={{ width: `${s.share}%` }} /></span>
              <b className="tabular-nums">{s.share}%</b>
            </li>
          ))}
        </ul>
        <Line>{t("film.verdict.body")}</Line>
      </>
    );
  }
}
