import { create } from "zustand";
import type { Lang, Mode } from "../api/types";

export type Tab = "live" | "trace" | "whatif" | "cause" | "script";
export type Screen = "home" | "story" | "match" | "autopsy" | "lab" | "explore" | "clip";
/** How much a page shows: visuals and one line, or every number, formula and link. */
export type Depth = "simple" | "expert";
/** "Your clip" needs the clip server, which only runs on the owner's PC: the live site leaves it out.
 *  It shows in dev, in a build made with VITE_SHOW_CLIP=1, or when the page is given ?clips=<server>. */
const env = (import.meta as { env?: Record<string, string | boolean> }).env ?? {};
export const CLIP_ON = env.DEV === true || env.VITE_SHOW_CLIP === "1" || /[?&]clips=/.test(location.search);
const SCREENS: Screen[] = ["home", "story", "match", "autopsy", "lab", "explore", ...(CLIP_ON ? (["clip"] as Screen[]) : [])];
/** Old links keep working: Analysis and Report became the Match page, and the match library went
 *  when the site came down to its one match, Chelsea v Manchester City. */
export const ALIASES: Record<string, Screen> = { analysis: "match", report: "match", matches: "match" };
/** #/story, #/match, #/autopsy, #/lab, #/explore; anything else is the home page. */
export const screenFromHash = (): Screen => {
  const s = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0];
  return ALIASES[s] ?? (SCREENS.includes(s as Screen) ? (s as Screen) : "home");
};

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private mode: preferences just don't persist */
  }
};

const getParams = () => {
  try {
    if (typeof window !== "undefined" && window.location) {
      return new URLSearchParams(window.location.search);
    }
  } catch {
    /* ignore */
  }
  return new URLSearchParams();
};

const params = getParams();
const initialDepth = (params.get("depth") ?? read("rc.depth") ?? "simple") as Depth;
const initialLang = (params.get("lang") ?? read("rc.lang") ?? "en") as Lang;
const initialClub = (params.get("club") ?? read("rc.club") ?? null) as "home" | "away" | null;
const initialPlayer = params.get("player") ?? read("rc.player") ?? null;
const initialFocus = params.get("focus") ?? read("rc.focus") ?? null;
const initialOverlay = (params.get("overlay") ?? read("rc.overlay") ?? "false") === "true";

type UiState = {
  depth: Depth;
  /** the API's explanation mode, derived from depth; "studio" is asked for explicitly by the broadcast script export */
  mode: Mode;
  lang: Lang;
  tab: Tab;
  screen: Screen;
  reducedMotion: boolean;
  /** user override of the 3D stage (2D pitch is always available) */
  view: "3d" | "2d";
  shortcutsOpen: boolean;
  /** share of the stage's width covered by overlaid copy (home hero); the camera frames the rest */
  stageInset: number;
  /** Saved personalization preferences (My Club & My Player) */
  favoriteClub: "home" | "away" | null;
  favoritePlayerId: string | null;
  /** Active player focus across pages */
  focusPlayerId: string | null;
  /** Live broadcast overlay feed visibility in Expert/Studio mode */
  broadcastOverlay: boolean;
  setStageInset(k: number): void;
  setDepth(d: Depth): void;
  /** @deprecated the fan/analyst/studio switch became Simple ↔ Expert; kept so old screens compile */
  setMode(m: Mode): void;
  setLang(l: Lang): void;
  setTab(t: Tab): void;
  setScreen(s: Screen): void;
  setView(v: "3d" | "2d"): void;
  setShortcuts(o: boolean): void;
  setFavoriteClub(c: "home" | "away" | null): void;
  setFavoritePlayerId(p: string | null): void;
  setFocusPlayerId(p: string | null): void;
  setBroadcastOverlay(o: boolean): void;
};

const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

const modeFor = (d: Depth): Mode => (d === "expert" ? "analyst" : "fan");
const depth0: Depth = initialDepth === "expert" ? "expert" : "simple";

export const useUi = create<UiState>((set) => ({
  depth: depth0,
  mode: modeFor(depth0),
  lang: ["en", "hi", "es"].includes(initialLang) ? initialLang : "en",
  tab: "live",
  screen: screenFromHash(),
  reducedMotion: motionQuery.matches,
  view: motionQuery.matches || params.get("view") === "2d" ? "2d" : "3d",
  shortcutsOpen: false,
  stageInset: 0,
  favoriteClub: initialClub === "home" || initialClub === "away" ? initialClub : null,
  favoritePlayerId: initialPlayer,
  focusPlayerId: initialFocus,
  broadcastOverlay: initialOverlay,
  setStageInset: (stageInset) => set({ stageInset }),
  setDepth(depth) {
    write("rc.depth", depth);
    set({ depth, mode: modeFor(depth) });
  },
  setMode(m) {
    useUi.getState().setDepth(m === "fan" ? "simple" : "expert");
  },
  setLang(lang) {
    write("rc.lang", lang);
    document.documentElement.lang = lang;
    set({ lang });
  },
  setTab: (tab) => set({ tab }),
  setScreen(screen) {
    const hash = screen === "home" ? "#/" : `#/${screen}`;
    if (location.hash !== hash) history.pushState(null, "", location.search + hash);
    set({ screen });
    window.scrollTo(0, 0);
  },
  setView: (view) => set({ view }),
  setShortcuts: (shortcutsOpen) => set({ shortcutsOpen }),
  setFavoriteClub(favoriteClub) {
    if (favoriteClub) write("rc.club", favoriteClub);
    else localStorage.removeItem("rc.club");
    set({ favoriteClub });
  },
  setFavoritePlayerId(favoritePlayerId) {
    if (favoritePlayerId) write("rc.player", favoritePlayerId);
    else localStorage.removeItem("rc.player");
    set({ favoritePlayerId });
  },
  setFocusPlayerId(focusPlayerId) {
    if (focusPlayerId) write("rc.focus", focusPlayerId);
    else localStorage.removeItem("rc.focus");
    set({ focusPlayerId });
  },
  setBroadcastOverlay(broadcastOverlay) {
    write("rc.overlay", String(broadcastOverlay));
    set({ broadcastOverlay });
  },
}));

motionQuery.addEventListener("change", (e) => useUi.setState({ reducedMotion: e.matches, view: e.matches ? "2d" : "3d" }));
window.addEventListener("popstate", () => useUi.setState({ screen: screenFromHash() }));
// an old #/lab or #/analysis link is shown under its new name
{
  const s = screenFromHash();
  const raw = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0];
  if (raw && raw !== s && s !== "home") history.replaceState(null, "", `${location.search}#/${s}`);
}
