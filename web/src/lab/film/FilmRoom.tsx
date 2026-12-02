import i18n from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "../autopsy/autopsy.css";
import "./film.css";
import { IconAgain, IconPause, IconPlay } from "./icons";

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
  steps: { id: string; video: string; poster: string; seconds: number; who?: string;
    /** seconds into the clip where the drawing has settled: the player stops there for the reader */
    pause_at?: number; caption?: "top" | "bottom"; kind: "move" | "mistake" | "note" | "verdict"; moved?: boolean;
    /** the analyst's own reading, no blame: its words by language */
    note?: { title: Record<string, string>; body: Record<string, string> } }[];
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
  move: { k: "The goal, as it happened", title: "{{scorer}} scores, {{minute}}.", body: "Watch it once at full speed. Then the film stops at each moment that decided it, and waits while you read." },
  mistake: {
    k: "Mistake {{i}} of {{n}} · {{p}}% of the blame",
    DUEL_LOST: { title: "{{name}} loses the duel to {{runner}}.", body: "Win it and the move dies about {{chance}}% of the time. That figure is an analyst's estimate, not a replay count." },
    MARKING_LOST: { title: "{{name}} lets {{runner}} go.", body: "{{runner}} gets goal-side and {{name}} never closes the gap. Staying tight stops {{stops}} of {{trials}} replays of this move." },
    LATE_STEP_UP: { title: "{{name}} doesn't step up with his line.", body: "He stays deeper than the rest of the back four and leaves {{runner}} room to attack the ball. Stepping up with them stops {{stops}} of {{trials}} replays of this move." },
    COLLISION: { title: "{{name}} runs into his own team-mate.", body: "{{name}} goes to {{runner}} as well instead of covering, the two {{def}} players collide and the ball breaks loose. Covering instead stops {{stops}} of {{trials}} replays of this move." },
    FOUL_IN_BOX: { title: "{{name}} holds {{runner}}.", body: "As the cross comes in {{name}} grabs {{runner}}, and a half-chance becomes a penalty. Hands off, it stays a contested cross: that stops {{stops}} of {{trials}} replays." },
    other: { title: "{{name}}'s mistake.", body: "Fixing it stops {{stops}} of {{trials}} replays of this move." },
  },
  verdict: { k: "The verdict", title: "Most of the blame: {{name}}.", body: "Each share is how much of the goal fixing that one mistake would undo, compared with the others.", est: "estimate", titleOne: "One mistake: {{name}}.", bodyOne: "Nobody else is at fault. The whole goal comes down to this one moment." },
  legend: { fault: "mistake", runner: "attacker", ball: "ball", should: "where he should be", ally: "defender" },
  note: { k: "Analyst's note · not a mistake", rail: "Note" },
  should: "Green marks where {{name}} should have been.",
  source: "Broadcast footage, slowed and annotated. Who did what is the analyst's call; the shares come from the replay engine.",
  back: "Back",
  cont: "Continue",
  held: "Paused so you can read",
  next: "Next",
  play: "Play",
  pause: "Pause",
  again: "Watch again",
  steps: "Film steps",
  restart: "Watch this moment again",
  toggle: "Play or pause",
  seeMistake: "Watch {{name}}'s mistake",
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
  move: { k: "गोल, जैसा हुआ", title: "{{scorer}} का गोल, {{minute}}.", body: "एक बार पूरी रफ़्तार से देखिए। फिर फ़िल्म हर उस पल पर रुकेगी जिसने गोल तय किया, और आपके पढ़ने तक रुकी रहेगी।" },
  mistake: {
    k: "ग़लती {{i}} / {{n}} · {{p}}% दोष",
    DUEL_LOST: { title: "{{name}} {{runner}} से मुक़ाबला हार जाते हैं।", body: "गेंद जीतते तो लगभग {{chance}}% बार मूव वहीं ख़त्म होता। यह विश्लेषक का अनुमान है, रीप्ले की गिनती नहीं।" },
    MARKING_LOST: { title: "{{name}} {{runner}} को छोड़ देते हैं।", body: "{{runner}} गोल की ओर आगे निकल जाते हैं और {{name}} दूरी कम नहीं करते। साथ रहते तो इस मूव के {{trials}} में से {{stops}} रीप्ले रुकते।" },
    LATE_STEP_UP: { title: "{{name}} अपनी लाइन के साथ आगे नहीं आते।", body: "वह बाक़ी डिफ़ेंडरों से पीछे रह जाते हैं और {{runner}} को गेंद पर जाने की जगह मिल जाती है। साथ आगे आते तो इस मूव के {{trials}} में से {{stops}} रीप्ले रुकते।" },
    COLLISION: { title: "{{name}} अपने ही साथी से टकरा जाते हैं।", body: "{{name}} कवर करने के बजाय {{runner}} की ओर ही जाते हैं, {{def}} के दोनों खिलाड़ी टकराते हैं और गेंद छूट जाती है। कवर करते तो इस मूव के {{trials}} में से {{stops}} रीप्ले रुकते।" },
    FOUL_IN_BOX: { title: "{{name}} {{runner}} को पकड़ लेते हैं।", body: "क्रॉस आते ही {{name}} {{runner}} को पकड़ते हैं, और एक आधा मौक़ा पेनल्टी बन जाता है। हाथ दूर रखते तो यह एक मुक़ाबले वाला क्रॉस रहता: इससे {{trials}} में से {{stops}} रीप्ले रुकते।" },
    other: { title: "{{name}} की ग़लती।", body: "इसे ठीक करने से इस मूव के {{trials}} में से {{stops}} रीप्ले रुकते हैं।" },
  },
  verdict: { k: "फ़ैसला", title: "सबसे ज़्यादा दोष: {{name}}.", body: "हर हिस्सा बताता है कि सिर्फ़ वह एक ग़लती ठीक करने से गोल कितना टलता, बाक़ियों के मुक़ाबले।", est: "अनुमान", titleOne: "एक ही ग़लती: {{name}}.", bodyOne: "और किसी की ग़लती नहीं। पूरा गोल इसी एक पल पर टिका है।" },
  legend: { fault: "ग़लती", runner: "हमलावर", ball: "गेंद", should: "जहाँ होना चाहिए", ally: "डिफ़ेंडर" },
  note: { k: "विश्लेषक की राय · ग़लती नहीं", rail: "राय" },
  should: "हरा निशान बताता है कि {{name}} को कहाँ होना चाहिए था।",
  source: "प्रसारण फ़ुटेज, धीमा करके और निशान लगाकर। किसने क्या किया, यह विश्लेषक का फ़ैसला है; हिस्से रीप्ले इंजन से आते हैं।",
  back: "पीछे",
  cont: "आगे बढ़ें",
  held: "पढ़ने के लिए रुका है",
  next: "आगे",
  play: "चलाएँ",
  pause: "रोकें",
  again: "फिर देखें",
  steps: "फ़िल्म के चरण",
  restart: "यह पल फिर देखें",
  toggle: "चलाएँ या रोकें",
  seeMistake: "{{name}} की ग़लती देखें",
  goalsLabel: "इस मैच के गोल",
};

const es: Dict = {
  eyebrow: "Sala de vídeo",
  model: "Modelo 3D",
  modelHint: "La reconstrucción 3D del motor para este gol",
  film: "Vídeo",
  filmHint: "El gol en las imágenes de la retransmisión, con el análisis dibujado encima",
  stage: "Imágenes del gol con el análisis dibujado encima",
  move: { k: "El gol, tal como fue", title: "Gol de {{scorer}}, {{minute}}.", body: "Míralo una vez a velocidad real. Después el vídeo se detiene en cada momento que lo decidió y espera mientras lees." },
  mistake: {
    k: "Error {{i}} de {{n}} · {{p}}% de la culpa",
    DUEL_LOST: { title: "{{name}} pierde el duelo con {{runner}}.", body: "Si lo gana, la jugada muere en torno al {{chance}}% de las veces. Es una estimación del analista, no un recuento de repeticiones." },
    MARKING_LOST: { title: "{{name}} deja ir a {{runner}}.", body: "{{runner}} gana la posición y {{name}} nunca cierra la distancia. Pegado a él se evitan {{stops}} de {{trials}} repeticiones de la jugada." },
    LATE_STEP_UP: { title: "{{name}} no sube con su línea.", body: "Se queda más atrás que el resto de la defensa y le deja a {{runner}} espacio para atacar el balón. Subiendo con ellos se evitan {{stops}} de {{trials}} repeticiones de la jugada." },
    COLLISION: { title: "{{name}} choca con su propio compañero.", body: "{{name}} va también a por {{runner}} en vez de cubrir, los dos jugadores del {{def}} chocan y el balón queda suelto. Cubriendo se evitan {{stops}} de {{trials}} repeticiones de la jugada." },
    FOUL_IN_BOX: { title: "{{name}} agarra a {{runner}}.", body: "Cuando llega el centro {{name}} agarra a {{runner}} y media ocasión se convierte en penalti. Sin agarrar, sigue siendo un centro disputado: así se evitan {{stops}} de {{trials}} repeticiones." },
    other: { title: "El error de {{name}}.", body: "Corregirlo evita {{stops}} de {{trials}} repeticiones de la jugada." },
  },
  verdict: { k: "El veredicto", title: "La mayor parte de la culpa: {{name}}.", body: "Cada parte es cuánto del gol se evitaría corrigiendo solo ese error, frente a los demás.", est: "estimación", titleOne: "Un solo error: {{name}}.", bodyOne: "Nadie más tiene culpa. Todo el gol depende de este momento." },
  legend: { fault: "error", runner: "atacante", ball: "balón", should: "dónde debía estar", ally: "defensor" },
  note: { k: "Nota del analista · no es un error", rail: "Nota" },
  should: "En verde, dónde debía estar {{name}}.",
  source: "Imágenes de la retransmisión, ralentizadas y anotadas. Quién hizo qué es criterio del analista; las partes salen del motor de repeticiones.",
  back: "Atrás",
  cont: "Continuar",
  held: "En pausa para leer",
  next: "Siguiente",
  play: "Reproducir",
  pause: "Pausa",
  again: "Ver otra vez",
  steps: "Pasos del vídeo",
  restart: "Ver este momento otra vez",
  toggle: "Reproducir o pausar",
  seeMistake: "Ver el error de {{name}}",
  goalsLabel: "Goles de este partido",
};

let registered = false;
function registerFilmWords() {
  if (registered) return;
  registered = true;
  for (const [lng, d] of [["en", en], ["hi", hi], ["es", es]] as const) i18n.addResourceBundle(lng, "translation", { film: d }, true, true);
}
registerFilmWords();

/** a phone-width screen puts the caption under the picture instead of on it */
function useWide() {
  const [wide, setWide] = useState(() => typeof window === "undefined" || window.innerWidth >= 900);
  useEffect(() => {
    const on = () => setWide(window.innerWidth >= 900);
    addEventListener("resize", on);
    return () => removeEventListener("resize", on);
  }, []);
  return wide;
}

/** about 200 words a minute, a breath to take in the picture first, never rushed, never stuck */
const readFor = (text: string) => Math.min(18, Math.max(6, 2.5 + text.split(/\s+/).filter(Boolean).length / 3.2));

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
  const wide = useWide();
  const [n, setN] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [done, setDone] = useState(false);
  const [progress, setProgress] = useState(0);
  // the reader's pause: the clip has stopped on its drawing and the caption is up
  const [reading, setReading] = useState(false);
  const [readT, setReadT] = useState(0);
  // bumped every time a step is chosen, so choosing the step already on screen restarts it
  const [take, setTake] = useState(0);
  const held = useRef(false);
  const video = useRef<HTMLVideoElement>(null);
  const step = film.steps[n];
  const name = (id?: string) => surname(film.names[id ?? ""] ?? id);
  const mistakes = film.steps.filter((s) => s.kind === "mistake");
  const shareOf = (id?: string) => film.shares.find((s) => s.player_id === id);
  const top = [...film.shares].sort((a, b) => b.share - a.share)[0];
  const lang = (i18n.language ?? "en").slice(0, 2);
  const pick = (r: Record<string, string>) => r[lang] ?? r.en;

  /** the words for a step: what the caption says and how long it stays */
  const copyOf = (s: Film["steps"][number]) => {
    if (s.kind === "move") {
      return { k: t("film.move.k"), title: t("film.move.title", { scorer: film.names[film.scorer], minute: film.minute ?? "" }), body: t("film.move.body", { def: film.defence }) };
    }
    if (s.kind === "note" && s.note) return { k: t("film.note.k"), title: pick(s.note.title), body: pick(s.note.body) };
    if (s.kind === "mistake") {
      const sh = shareOf(s.who);
      const kind = sh && ["DUEL_LOST", "MARKING_LOST", "LATE_STEP_UP", "COLLISION", "FOUL_IN_BOX"].includes(sh.kind) ? sh.kind : "other";
      const vars = { def: film.defence, name: name(s.who), runner: name(sh?.runner), chance: sh?.estimate ?? 0, stops: sh?.stops ?? 0, trials: sh?.trials ?? 200 };
      const body = t(`film.mistake.${kind}.body`, vars) + (s.moved ? ` ${t("film.should", { name: vars.name })}` : "");
      return { k: t("film.mistake.k", { i: mistakes.indexOf(s) + 1, n: mistakes.length, p: sh?.share ?? 0 }), title: t(`film.mistake.${kind}.title`, vars), body };
    }
    const one = film.shares.length === 1;
    return { k: t("film.verdict.k"), title: t(one ? "film.verdict.titleOne" : "film.verdict.title", { name: name(top?.player_id) }), body: t(one ? "film.verdict.bodyOne" : "film.verdict.body") };
  };
  const copy = copyOf(step);
  const readS = readFor(`${copy.title} ${copy.body}`);

  /** show step i from its start; `play` starts it playing (a click on a step or a name always does) */
  const goTo = useCallback((i: number, play?: boolean) => {
    const k = Math.max(0, Math.min(film.steps.length - 1, i));
    held.current = false;
    setReading(false);
    setReadT(0);
    setN(k);
    setTake((x) => x + 1);
    setDone(false);
    setProgress(0);
    if (play) setPlaying(true);
  }, [film.steps.length]);

  // a chosen step (a new one, or the same one again) starts from the top
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.currentTime = 0;
    if (playing) v.play().catch(() => setPlaying(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n, take]);

  /** the mistake step a player's share belongs to, if the film shows it */
  const stepOf = (playerId: string) => film.steps.findIndex((s) => s.kind === "mistake" && s.who === playerId);

  /** after the reader's pause: the clip plays on (its zoom eases out and play resumes) */
  const resume = useCallback(() => {
    setReading(false);
    setReadT(0);
    const v = video.current;
    if (!v) return;
    if (step.kind === "verdict") {
      if (n < film.steps.length - 1) goTo(n + 1);
      else { setPlaying(false); setDone(true); }
      return;
    }
    setPlaying(true);
    v.play().catch(() => undefined);
  }, [step.kind, n, film.steps.length, goTo]);

  // the reading clock runs only while the film is playing: Pause holds the caption as long as wanted
  useEffect(() => {
    if (!reading || !playing) return;
    let last = performance.now(), raf = 0;
    const tick = (now: number) => {
      setReadT((x) => {
        const y = x + (now - last) / 1000;
        if (y >= readS && step.kind !== "verdict") setTimeout(resume, 0);
        return y;
      });
      last = now;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [reading, playing, readS, resume, step.kind]);

  const toggle = () => {
    const v = video.current;
    if (!v) return;
    if (done) {
      setDone(false);
      goTo(0, true);
      return;
    }
    if (reading) { setPlaying(!playing); return; }
    if (playing) { v.pause(); setPlaying(false); }
    else { v.play().catch(() => undefined); setPlaying(true); }
  };

  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;

  const time = (v: HTMLVideoElement) => {
    setProgress(v.currentTime / (v.duration || step.seconds));
    if (step.pause_at != null && !held.current && v.currentTime >= step.pause_at) {
      held.current = true;
      v.pause();
      setReading(true);
    }
  };

  const ended = () => {
    if (step.kind === "verdict") {
      // the last word stays up: the shares are read, not flashed
      setReading(true);
      if (n === film.steps.length - 1) { setPlaying(false); setDone(true); }
      return;
    }
    if (!playing) return;
    if (n < film.steps.length - 1) goTo(n + 1);
    else { setPlaying(false); setDone(true); }
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select")) return;
      if (e.key === "ArrowRight") goTo(n + 1);
      else if (e.key === "ArrowLeft") goTo(n - 1);
      else if ((e.key === "Enter" || e.key === " ") && reading && step.kind !== "verdict") { e.preventDefault(); resume(); }
      else if (e.key === " " || e.key === "k") { e.preventDefault(); toggleRef.current(); }
      else if (e.key === "r") goTo(n, true);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [n, goTo, reading, resume, step.kind]);

  const total = film.steps.reduce((x, s) => x + s.seconds, 0);
  const label = (s: Film["steps"][number]) => (s.kind === "move" ? t("film.move.k") : s.kind === "verdict" ? t("film.verdict.k") : s.kind === "note" ? t("film.note.rail") : name(s.who));
  // on a wide screen the caption shows on the frozen picture; on a phone it always sits below it
  const showCaption = !wide || reading;
  const side = step.caption === "top" ? "top" : "bottom";

  const caption = (
    <section key={`${step.id}-cap`} aria-live="polite" className={`film-caption ${wide ? `is-over is-${side}` : "is-below"}`}>
      <div className="film-caption-inner">
        <div className="film-caption-head">
          <p className="film-caption-k">{copy.k}</p>
          {reading && step.kind !== "verdict" && <p className="film-held" aria-hidden>{t("film.held")}</p>}
          <h2 className="film-caption-title font-display">{copy.title}</h2>
        </div>
        <div className="film-caption-text">
        {step.kind === "verdict" && (
          <ul className="film-shares">
            {[...film.shares].sort((a, b) => b.share - a.share).map((s) => (
              <li key={s.player_id}>
                {stepOf(s.player_id) >= 0 ? (
                  <button type="button" className="film-share-name film-share-link rc-press" title={t("film.seeMistake", { name: name(s.player_id) })}
                    onClick={() => goTo(stepOf(s.player_id), true)}>
                    {name(s.player_id)}{s.estimate != null && <em>{t("film.verdict.est")}</em>}
                  </button>
                ) : (
                  <span className="film-share-name">{name(s.player_id)}{s.estimate != null && <em>{t("film.verdict.est")}</em>}</span>
                )}
                <span className="film-share-bar"><i className={s.estimate != null ? "is-est" : ""} style={{ width: `${s.share}%` }} /></span>
                <b className="tabular-nums">{s.share}%</b>
              </li>
            ))}
          </ul>
        )}
        <p className="film-caption-body">{copy.body}</p>
        <div className="film-caption-foot">
          <p className="film-legend" aria-hidden>
            <span><i className="is-fault" />{t("film.legend.fault")}</span>
            <span><i className="is-runner" />{t("film.legend.runner")}</span>
            <span><i className="is-ball" />{t("film.legend.ball")}</span>
            {step.kind === "note" && <span><i className="is-ally" />{t("film.legend.ally")}</span>}
            {step.moved && <span><i className="is-should" />{t("film.legend.should")}</span>}
          </p>
          {reading && step.kind !== "verdict" && (
            <button type="button" onClick={resume} className="film-continue rc-press">
              {t("film.cont")}
              <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden><path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          )}
        </div>
        {step.kind === "verdict" && <p className="film-caption-src">{t("film.source")}</p>}
        </div>
        {reading && step.kind !== "verdict" && (
          <span className="film-readbar" aria-hidden><i style={{ transform: `scaleX(${Math.min(1, readT / readS)})` }} /></span>
        )}
      </div>
    </section>
  );

  return (
    <div className="film-room absolute inset-0">
      <div className="film-stage">
        <div className="film-frame">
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
            onTimeUpdate={(e) => time(e.currentTarget)}
          />
          {!reading && (
            <button type="button" className="film-hit" aria-label={t("film.toggle")} onClick={toggle}>
              {(!playing || done) && (
                <span className="film-bigplay" aria-hidden>
                  {done ? <IconAgain size={30} /> : <IconPlay size={30} />}
                </span>
              )}
            </button>
          )}
          {/* while it plays, only a small chip says what this step is */}
          {wide && !reading && (
            <p key={`${step.id}-chip`} className="film-chip"><b>{String(n + 1).padStart(2, "0")}</b>{step.kind === "mistake" || step.kind === "note" ? `${copy.k.split(" · ")[0]} · ${label(step)}` : copy.k}</p>
          )}
          {wide && showCaption && caption}
        </div>
        {!wide && caption}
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
          <button type="button" onClick={() => goTo(n, true)} aria-label={t("film.restart")} title={t("film.restart")} className="film-ctl rc-press">
            <IconAgain size={16} />
          </button>
          <button type="button" onClick={toggle} className="autopsy-play rc-press" aria-label={done ? t("film.again") : playing ? t("film.pause") : t("film.play")}>
            <span className="hidden sm:inline">{done ? t("film.again") : playing && !reading ? t("film.pause") : t("film.play")}</span>
            <span className="autopsy-play-icon">{done ? <IconAgain size={14} /> : playing && !reading ? <IconPause size={14} /> : <IconPlay size={14} />}</span>
          </button>
        </div>
      </header>

      <nav aria-label={t("film.steps")} className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-b from-transparent to-[#04060f]/85 px-3 pb-3 pt-6 sm:px-6 sm:pb-4">
        <div className="autopsy-dock pointer-events-auto flex items-center gap-2 sm:gap-3">
          <button type="button" onClick={() => goTo(n - 1, true)} disabled={n === 0} aria-label={t("film.back")} className="autopsy-step rc-press">
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          <ol className="flex min-w-0 flex-1 gap-1.5 sm:gap-2">
            {film.steps.map((s, i) => {
              const fill = i < n ? 1 : i === n ? progress : 0;
              return (
                <li key={s.id} className="min-w-0" style={{ flex: `${Math.max(s.seconds, total * 0.1)} 1 0` }}>
                  <button type="button" onClick={() => goTo(i, true)} aria-label={label(s)} aria-current={i === n ? "step" : undefined} className={`autopsy-seg ${i === n ? "is-here" : i < n ? "is-done" : ""}`}>
                    <span className="hidden truncate md:block">{label(s)}</span>
                    <span className="autopsy-track"><i className={s.kind === "mistake" || s.kind === "verdict" ? "is-lime" : ""} style={{ transform: `scaleX(${fill})` }} /></span>
                  </button>
                </li>
              );
            })}
          </ol>
          <button type="button" onClick={() => goTo(n + 1, true)} disabled={n === film.steps.length - 1} aria-label={t("film.next")} className="autopsy-step rc-press">
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden><path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </div>
      </nav>
    </div>
  );
}
