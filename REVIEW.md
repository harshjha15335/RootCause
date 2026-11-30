# Root Cause: independent review (branch `match-analysis`, working tree as of 30 Nov 2026, ~14:40–15:00 IST)

Nothing in the repo was modified. A throwaway production build went to the scratchpad, not to `web/dist`.

## What I ran

- `npx tsc --noEmit -p .` in `web/`: **clean (exit 0)**.
- `npx vitest run`: **7 files, 59/59 pass** (11.5 s).
- `npm audit --omit=dev`: **1 moderate** (i18next < 26.3.4, GHSA-6jcc-5g8w-32mx, prototype-walk DoS in deepExtend). A full `npm audit` (dev dependencies included) reports **7**: tinypool (critical, via vitest 2.1.9), postcss ≤ 8.5.22 (high), esbuild ≤ 0.24.2 and vite 5.4.14 (moderate), @vitest/mocker (moderate), i18next (moderate).
- `vite build --base ./` into the scratchpad: OK. Chunk sizes are under Performance below.
- Dev server via the browser preview. I opened every page at 1440×900, 1280×800 and 375×812, and stepped through every Autopsy goal and every step with a script. I spot-checked Hindi and Spanish.
- The live preview (`/preview/sterling-tapin/`) serves the same entry hash (`index-nQVd4Xp7.js`) as my local build, so the preview **is** this working tree's code.
- I scanned for secrets across all 479 tracked files and the full git history (`--all -p`) with patterns for AWS, GitHub, Google, OpenAI-style keys, private keys, Azure connection strings, SAS, JWTs and passwords.

**Caveat:** while I was reviewing, another process rewrote `web/public/showcase/wlb-msb-2023-11-12/*` twice (mtimes 14:43 and 14:49). The new untracked `footage/…-g4.json` suggests Akanji-goal footage work. I saw the 45:27 Akanji verdict change from "Gallagher 52% / Disasi 29% / Silva 19%" to "Disasi 73% / Caicedo 27%" between two loads. Numbers quoted below for g4 are from the later snapshot. Re-check any data-level finding after the regeneration settles.

---

## Findings, highest priority first

### 1. HIGH · Content integrity · Some "200 replays" numbers are hand-set estimates, not replays
- **Where:** `web/tools/defence_model.py` ~L933–951 (the `duels` loop: `x.prevented = int(round(base * p))`). The values come from `web/tools/source/wlb-msb-2023-11-12/footage/wlb-msb-2023-11-12-g3.json` `calls.duels[].p` (0.10 for Dias, 0.15 for Gvardiol). That file is untracked.
- **Shows:** Autopsy 36:24 Sterling, steps "Mistake 1 of 3" and "Mistake 3 of 3", "200 replays", "Verdict" and "The fix" ("Gvardiol wins it: 29% of the blame, 170 of 200 replays still score"). The same numbers appear in the Match page's "Who was to blame".
- **What's wrong:**
  - The page says "Winning it, 30 of the 200 goals in 200 replays disappear". That number is just `200 × 0.15`. The spec's own note says these were "set low … because Walker carries the majority of the blame".
  - The home page says "measured, not guessed". The engine step says "Replay 200×. The same attack, with small random changes."
  - For these two mistakes neither claim is true, and the blame split (51/29/20) is partly authored.
- **Repro:** open `?goal=wlb-msb-2023-11-12-g3#/autopsy`, then step to Mistake 1 and Verdict. Compare with the g3 spec JSON.
- **Fix:**
  - Either simulate duel fixes for real (as COLLISION does with `TACKLE_WIN_P`), or label them in the UI as "analyst estimate", with a different bar style and no "in 200 replays" wording.
  - Keep estimated shares out of the blame denominator, or show them separately.
  - Change the home copy so it doesn't claim everything is measured.

### 2. HIGH · Clarity/correctness · The Autopsy (and Explore) use the raw data clock, not match minutes
- **Where:** `web/src/lab/autopsy/stadium.ts:64` (`clock`) is used for the goal chips, step titles and verdict times. `MatchScreen` (Explore) shows "MCI GOAL, 24:04". `matchMinute()` in `web/src/lib/format.ts:51` exists and the Match page and Lab use it.
- **Shows:**
  - Chips read 24:04, 28:24, 36:24, 45:27, **53:31** Haaland (real 47′), **73:25** Jackson (67′), **92:34** Rodri (86′), **101:25** Palmer (90+5′).
  - The Palmer step says "Cole Palmer scored it at 101:25" and "98:45 · Broja wins a penalty".
  - The Match page shows the same goals as 47′, 67′, 86′, 90+5′.
- **Why it matters:** a fan sees a 101st-minute goal and two pages that disagree. The data clock runs on through the 52-minute first half (`half_s` = 3120).
- **Fix:** drive every fan-facing time from `matchMinute(s, half_s)`, or a `45+1:20`-style broadcast clock as in the Lab. Do this for the chips, titles, verdict lines, `honest` lines and the Explore headings. Keep raw seconds only in Expert mode, if at all.

### 3. HIGH · Clarity · "X% of the blame" reads as fault for the goal, but it is only a share among the fixes
- **Shows:**
  - Silva goal: "BERNARDO: 100% OF THE BLAME", yet the next line says that with the fix "goals fall from 200 to 142". The goal still scores 71% of the time.
  - Jackson goal: "DIAS: 100%" with 30 of 126 replays still scoring.
  - "The fix" step then says "In this replay the move breaks down", which contradicts "142 of 200 still score".
- **Fix:**
  - Lead with the effect, for example "Fixing Bernardo stops 29% of these goals", and give the share second ("the only mistake found").
  - Reword `fix.bodyLost`/`bodyOpen` to "In the replay shown, the move breaks down; in 142 of 200 it still scores."
  - Add one line on the Trial step explaining why "As played" isn't 100% (Haaland's 47′ goal is 80%, Akanji's was 40% in the earlier build).

### 4. HIGH · CI · The `web/` app is not tested or type-checked in CI at all
- **Where:** `.github/workflows/ci.yml`. The `frontend` job runs `npm ci && npm run lint` in **`frontend/`**, an older 12-line static app. Nothing runs `web/`'s `tsc -b`, `vitest` or `vite build`. The GitHub Pages deploy is a manual script (`web/tools/pages.sh`) that pushes `dist/` from a developer machine.
- **Fix:** add a `web` job with node 24 that runs `npm ci`, `npx tsc -b`, `npx vitest run`, `npx vite build`, and `npm audit --omit=dev --audit-level=high`. Optionally deploy Pages from CI with `actions/deploy-pages`, so published builds are reproducible and not "+dirty" local trees. `pages.sh` stamps `+dirty`, and the current preview was built from an uncommitted tree.

### 5. MEDIUM-HIGH · Performance · three.js (744 kB) and a 400 kB entry chunk load on every page; the home page also downloads ~5 MB of JSON
- **Where:**
  - `web/src/App.tsx:11` imports `Home` statically.
  - `Home` pulls in `HeroTimestack` → `three/timestackHero.ts` → `three`.
  - The built `index.html` has `<link rel="modulepreload" href="three-*.js">`, which contradicts the comment in `vite.config.ts`.
  - On first load the home page also fetches `ticks.json` (1.5 MB), `messages.json` (2.7 MB) and `replays.json` (0.3–0.4 MB). These come from the network log on `/`.
- **Numbers:** entry 400 kB (137 kB gzip), three 744 kB (191 kB gzip), Stage 266 kB, Autopsy 123 kB. On a phone the home page parses about 1.3 MB of JS plus about 5 MB of JSON before you can interact.
- **Fix:**
  - Lazy-load `HeroTimestack` behind `Suspense`, with a static poster first.
  - Load `messages.json`/`ticks.json` only on the screens that need them (Explore), not from shared stores at boot.
  - Consider gzipped/binary formats for ticks and messages.

### 6. MEDIUM · Performance/hygiene · About 17 MB of unused legacy demo data is shipped publicly
- **Where:** `web/public/showcase/p-1008`, `p-1009`, `p-1014`, `p-1017` (about 4 MB each, including 2.8 MB `messages.json`). `DEMO_MATCHES` is only `["wlb-msb-2023-11-12"]` (`src/api/rest.ts:87`). Only tests use these folders (`tests/autopsy.test.ts:10`, `journey.test.ts:10`, `lab.test.ts:19`, `format.test.ts:3`). They are live at e.g. `…/preview/sterling-tapin/showcase/p-1008/messages.json` (HTTP 200, 2.8 MB).
- **Fix:** move them to `web/tests/fixtures/`, point the tests there, and drop them from `public/`. The deploy shrinks from 26 MB to about 9 MB.

### 7. MEDIUM · Clarity · The engine step contradicts most of the mistakes it explains
- **Shows:** every traced goal's last step says "1 Spot. Every defender out of line in the move. 2 Fix one. **Put him level with his line.**" But the actual mistakes are a shirt pull (Cucurella), a collision (James), lost markers (Bernardo, Walker, Cucurella, Dias, Caicedo) and lost duels (Gvardiol, Dias). Only Disasi's LATE_STEP_UP matches.
- **Fix:** make step 2 generic ("Fix one: put him where he should have been, tight on his man, level with his line, or winning his duel") or tailor it to the goal's mistake kinds. The strings are in `web/src/lab/autopsy/i18n.ts` `engine.*`, in all three languages.

### 8. MEDIUM · Clarity · "The move" copy is the same for set pieces and open play
- **Shows:** Silva (corner) and Akanji (corner): "The yellow line is X's back line. Watch who drops behind it as Chelsea build the attack." There is no build-up at a corner and nobody "drops behind" a line.
- **Akanji (later build):**
  - The goal is labelled "Corner · set-piece goal". The Match page says "Headed in Bernardo's corner".
  - The mistake reads "Disasi stood 5.4 m behind his line … **keeping Akanji onside**" at 45:00, 27 s before the goal ("traced it to a mistake 27 seconds earlier").
  - You can't be offside from a corner kick, so a fan will read this as wrong.
  - Possibly the 27 s phase is the move that won the corner. If so, say that; otherwise the trace window is wrong for this goal. **Needs football verification (unverified).**
- **Fix:** add set-piece variants of `move` copy and of the LATE_STEP_UP verdict line, keyed on `goalType` / `how.kind`. Check that the trace window for corner goals starts at the corner.

### 9. MEDIUM · Clarity · "Lost him: 1.4 m away" isn't credible as a mistake
- **Shows:** Sterling goal: "KYLE WALKER LOST STERLING: 1.4 M AWAY". Elsewhere "lost" means 4–14 m.
- **Fix:** below a threshold (about 2.5 m), phrase it as "was beaten to the ball by Sterling" or "let Sterling get goal-side", or show who was goal-side rather than a distance. Defined around the `mistake.titleLost` strings and `BEATEN_TO_IT_M` in `defence_model.py`.

### 10. MEDIUM · Clarity/consistency · The two penalties are treated completely differently
- **Shows:**
  - Haaland's penalty (24:04) gets 9 steps, two mistakes, replays and "Cucurella 60%".
  - Palmer's penalty (101:25 / 90+5′) gets 3 steps, "THE MISTAKE: DIAS FOULED BROJA", with no replays and no percentage.
  - The manifest calls g8 "untraced … deterministic set-piece".
  - The home page says "8 goals · 6 traced". The Match page says "a defender's mistake behind 7 of the 8 goals".
- **Fix:** handle both penalties the same way (a foul-in-box trace for Palmer, or the honest verdict for both). Make the traced count a single number used on every page.

### 11. MEDIUM · Clarity · The "No defender at fault" claim for Rodri may not be backed by a test
- **Where:** `web/tools/build_wlb_msb_showcase.py:1399–1404`. `tested.base = min(fixed_goals of considered…) or baseline`. When no suspect was considered, `base` equals the baseline (200), so the page says "**Fixing any one defender still left the goal in every one of 200 replays**". The Match page says "Root Cause fixed each defender in turn, and the goal still went in all 200 times".
- **Conflict:** the manifest's reason for g7 is "double deflection … **beyond physical simulation**", and the move step says "Nobody drops far behind it in this move". In other words, possibly nothing was fixed or replayed. **Unverified:** I didn't run the builder to see whether `considered` is empty for g7.
- **Fix:** emit `tested` only when `considered` is non-empty, and include `n_tested`. Otherwise say "No defender was out of position; a deflected 9% shot".

### 12. MEDIUM · UX bug · Back/Next/step-click restarts playback after the user pauses
- **Where:** `web/src/screens/Autopsy.tsx` `goTo(i, play = true)` (~L230). It is called with the default from Back (L384), Next (L413), the segment bar (L398) and the arrow keys (L260–261).
- **Repro:** on any goal, click Pause, then click "Verdict". It starts playing and auto-advances to "The fix" after 7 s, which isn't enough to read the verdict.
- **Fix:** manual navigation should keep the current play state: `goTo(i, playing)`, or `false` after an explicit pause. Consider longer `dur` values for the verdict and fix steps (`stadium.ts:119–122`).

### 13. MEDIUM · Data plumbing · Committed `library.json` is stale and out of step with the data
- **Where:** `web/public/showcase/library.json` at HEAD (now also modified in the tree):
  - The club names are "West London Blues" / "Manchester Sky Blues"; `meta.json` says Chelsea / Manchester City.
  - g1 and g4 are `traced:false`; the manifest traces g1–g6.
- **Why:** `npm run dev` doesn't regenerate it, and HANDOFF.md tells people to `git checkout` it after every build. Dev and tests therefore run against a different index than production.
- **Fix:** regenerate it in a `predev` script, or stop committing it (gitignore it and generate it at build time).

### 14. MEDIUM · Deep links · Goal IDs aren't stable across files; unknown IDs get fuzzy-matched
- The Autopsy uses `…-g1`…`-g6` for traced goals and `…-s5554` / `…-s6085` for the two untraced ones. `library.json` and the manifest call them `-g7` / `-g8`. **`?goal=wlb-msb-2023-11-12-g8#/autopsy` → 404.**
- `Autopsy.tsx:72–80` falls back to suffix and substring matching. `?goal=1` silently opens 24:04 Haaland, because every ID contains "1".
- **Fix:** use one ID scheme everywhere (`-gN`), accept `-sNNNN` as a legacy alias, and drop the substring fallback.

### 15. MEDIUM · i18n · The Autopsy 404 is hard-coded in English
- **Where:** `web/src/screens/Autopsy.tsx:115–131` ("Goal “…” not found in this match.", "View Match Autopsy").
- **Repro:** set the language to ES or HI and open `?goal=zzz#/autopsy`.
- **Fix:** move the strings to `autopsy.notFound` / `autopsy.backToAll` in en/hi/es.

### 16. MEDIUM · Explore page · Never-resolving pipeline states and raw debugger text
- **Shows (`#/explore`):**
  - "Explanation pending", "Explainer waiting · Highlights waiting · Recap waiting · Persona waiting".
  - "Debugger numbers only".
  - "at foul_in_box(H3)" and "at collision(H2)", with raw slot IDs.
  - Sentences run into timestamps ("…became a penalty.20:25").
  - "Share of the blame 0% 60%".
  - The verdict is shown before the replay reaches the goal.
  - The 3D stage is a blank blue area for 5–10 s with no loader.
  - The header highlights "Analysis" while on Explore.
- **Fix:** on the static site, hide agent-pipeline states, or mark them "offline demo". Add a space or separator before the timestamp chips. Hide slot IDs. Add a loader.

### 17. MEDIUM · Mobile layout (375 px)
- **Header:** the nav scrolls horizontally behind the ★ and language buttons. "Autopsy" is cut off and "Tactics Lab" is hidden unless you swipe; there is no affordance and no Explore link at all.
- **Autopsy:**
  - The copy card covers about 40% of the screen and has its own inner scroll; the disclaimer is cut off.
  - The step bar loses its labels.
  - Desktop labels are truncated even at 1280 px ("200 REPLA…", "THE EN…").
- **Match:** the "Root Cause found a defender's mistake behind 7 of the 8 goals" pill is wider than the viewport and clipped on both sides.
- **Story:** blank for about 5 s before the 3D appears, with no loader.
- There is no horizontal page scroll anywhere (`scrollWidth` = 375 on every page).
- **Fix:** collapse the nav into a menu below about 420 px, shorten step labels ("Replays", "Engine"), let the pill wrap, and add loaders.

### 18. MEDIUM · Clarity · Jargon and inconsistent framing visible to fans
- Every step shows the footer "Illustrative off-ball movement. Highlighted evidence positions and replay results stay recorded." It is unclear, and it conflicts with the claims elsewhere that the 24:04 and 28:24 positions are measured from footage.
- "Meeting 1" appears in the Autopsy header, the Story ("a traced goal from Meeting 1") and the Home library ("Meetings of the same two clubs … MEETING 1"), though the site has one match.
- The `<meta name="description">` and the home copy say Root Cause works "live"; the site is a static replay.
- The Haaland penalty says "the cross is only a 0.10 xG chance", yet without the foul 13 of 200 replays (6.5%) still score; 0.10 × 200 would be 20. Explain that the replays model more than xG, or align the numbers.
- **Fix:** rewrite the disclaimer per step ("Players off the ball are approximate; the highlighted positions and replay counts are measured"), drop "Meeting N" while there is one match, and remove "live" from the meta and hero.

### 19. MEDIUM · Product credibility · Verdicts change a lot with analyst inputs
The same Akanji goal flipped from "Gallagher lost Akanji, 52%" to "Caicedo lost Akanji / Disasi 73%" between two data builds minutes apart. The change came from the `marks` calls in the footage spec. That's fine during development, but before publishing the verdict should come with a confidence note, plus a regression test pinning each goal's culprit and share. The existing tests check structure, not verdicts.

### 20. LOW-MEDIUM · Security · Dependency advisories
- **Runtime:** i18next 24.2.3 → ≥ 26.3.4 (moderate DoS via deepExtend). Exploitability is low, because the translation resources are static and first-party.
- **Dev:** vitest 2.1.9 → tinypool (critical prototype-pollution → RCE gadget), postcss 8.5.1 (high: sourceMappingURL file read, `</style>` XSS in stringify), esbuild/vite 5.4.14 (dev-server cross-origin read).
- The vite dev-server issue matters because `npm run dev` binds localhost and any website could read dev-server responses.
- **Fix:** upgrade vite to ≥ 6.x / the current 7.x, vitest to the current version, postcss ≥ 8.5.34, and i18next ≥ 26.3.4 (check the react-i18next compatibility). Add `npm audit` to CI.
- **Python:** pins in `requirements.txt` are hash-locked and recent (fastapi 0.143.0, starlette 1.8.0, aiohttp 3.14.5, pyjwt 2.15.1, cryptography 50.0.2, jinja2 3.1.6, urllib3 2.8.0, requests 2.34.2). I could not check them against an advisory database offline: **unverified**. Add `pip-audit -r requirements.txt` to CI. `web/tools/requirements-analysis.txt` pins `socceraction==1.5.3` and `multimethod<2` with no hashes (tooling only).

### 21. LOW · Security · `innerHTML` in the Autopsy hover tooltip
- **Where:** `web/src/screens/Autopsy.tsx:199` (`el.innerHTML = html`). The HTML is built in `web/src/lab/autopsy/stadium.ts:1153` from `lab.names[i]`, `lab.clubs[].name`, `kit_primary` (interpolated into a `style` attribute) and a translated string.
- **Risk:** all the data is same-origin static JSON, so the risk is low today. It becomes XSS the moment names come from an API, an upload or a user ("upload a clip" is on the roadmap).
- **Fix:** render the tooltip with React state, or build it with `textContent` and `style.background`. Validate `kit_primary` against `/^#[0-9a-f]{3,8}$/i`.
- This is the only raw-HTML sink in `web/src`. There is no `dangerouslySetInnerHTML`, `eval` or `document.write`.
- URL and hash handling is safe:
  - `screenFromHash` whitelists screens.
  - `?demo=` is whitelisted against `DEMO_MATCHES` (`rest.ts:93`).
  - `?goal=` is only rendered as React text.
  - Fetch URLs are built from whitelisted IDs.

### 22. LOW · Security · No CSP or security headers on the public site
GitHub Pages can't set headers. Add a `<meta http-equiv="Content-Security-Policy">` to `web/index.html`, for example `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors` (frame-ancestors is ignored in meta; accept that). The Azure `frontend/default.conf.template` nginx config also sets no CSP, X-Content-Type-Options or Referrer-Policy.

### 23. LOW · Security · 17 old previews stay public on gh-pages
`preview/analysis`, `autopsy`, `autopsy-design`, `focus`, `home`, `looks`, `match`, `match-analysis`, `penalty-2404`, `realism`, `rethink`, `rules-fixes`, `shell`, `silva-corner`, `sterling-tapin`, `tactics-lab`, `ui-fixes`. Each is about 26 MB and can contain unreviewed or contradictory content. Add a `pages.sh prune` and delete stale previews.

### 24. LOW · Security (local tool) · The position editor accepts cross-site POSTs
- **Where:** `web/tools/position_editor.py:95–104`. It binds 127.0.0.1, which is good, but `/api/save` has no Origin or token check.
- **Risk:** `json.loads` accepts a `text/plain` "simple" request, so any web page open while the editor runs can overwrite `source/…/edits/<goal>.json`. `GET /api/state?goal=<unknown>` also raises `StopIteration` (HTTP 500).
- **Fix:** reject requests whose `Origin` isn't `http://localhost:8765` / `127.0.0.1:8765`, require `Content-Type: application/json`, and return 404 for unknown goals.

### 25. LOW · Backend API (`api/`) · Auth is fine; authorization is coarse
- **Where:** `api/main.py:69–76`.
- **Good:**
  - In `azure` mode every route except `/health` and `/ready` validates an Entra RS256 JWT: audience, issuer, `tid` and the `access_as_user` scope (`api/auth.py`).
  - Pydantic contracts constrain IDs (`^[A-Za-z0-9_-]{1,100}$`) and list sizes.
  - CORS is limited to `FRONTEND_ORIGIN`.
  - Infra uses `disableLocalAuth`, managed identity and `allowBlobPublicAccess:false` (`infra/resources.bicep`).
- **Gaps:**
  - Any authenticated tenant user can `POST /ingest/evidence` (write traces that drive the explanations), `POST /matches/{id}/finish` on anyone's match, and create matches up to the global quota. There are no roles or ownership checks.
  - `local-demo` mode (the default when `ROOTCAUSE_MODE` is unset) has **no auth at all**. Bicep sets `azure`, but a misconfigured deploy would be open.
  - The legacy `frontend/app.js` has the user paste a bearer token into a text field and sends it as a WebSocket subprotocol, so it appears in `Sec-WebSocket-Protocol` and can be logged by proxies.
- **Fix:**
  - Require an app role (e.g. `Ingest.Write`) for `/ingest/evidence` and `/finish`.
  - Refuse to start in `local-demo` when `WEBSITE_SITE_NAME`/`CONTAINER_APP_NAME` is set.
  - Use MSAL in the frontend instead of pasted tokens.
- **Deployment state unverified:** `deploy.yml` only runs if `vars.AZURE_CLIENT_ID` is set. HANDOFF.md says a push to `main` triggers an Azure deploy.

### 26. LOW · Secrets · None found
- No keys, tokens, connection strings, private keys or JWTs in tracked files or anywhere in git history.
- `.env` is gitignored, and `.env.example` holds only blank placeholders.
- `infra/main.parameters.json` uses `${…}` substitutions.
- CI runs gitleaks over the history and the tree.
- **Minor privacy and portability issues:**
  - `web/tools/build_wlb_msb_showcase.py:30` hard-codes `C:\Users\ranja\.gemini\antigravity-ide\scratch\RootCause_data`.
  - `docs/MERGE_ROLE2.md:19` names a personal author handle.
  - The untracked `HANDOFF.md` contains a personal email and a OneDrive path, and `.claude/` and `HANDOFF.md` are not in `.gitignore`, so one `git add -A` would commit them. Add both to `.gitignore`.

### 27. LOW · CI hardening
- Actions are pinned by tag (`@v4`, `@v5`, `@v6`, `azure/login@v2`), not by SHA.
- `deploy.yml` re-runs `npm ci && npm run lint` for the legacy `frontend/` only.
- The Bicep binary is downloaded with no checksum (gitleaks, by contrast, is verified).
- **Fix:** pin to SHAs and verify the Bicep download.

### 28. LOW · Code quality · Duplicated or fragile logic likely to cause bugs
- **Two `surname` implementations:**
  - `web/src/lib/format.ts:60` drops the first word ("Kevin De Bruyne" → "De Bruyne").
  - `Autopsy.tsx:28` and `MatchLab.tsx:419` keep only the last word ("Bruyne").
  - Names will differ between pages for multi-word surnames. Use one helper.
- **Clock formatting** is duplicated (`stadium.ts:64` vs `format.ts` `matchMinute` vs the Lab's broadcast clock). See finding 2.
- **`tools/library.mjs`** parses `DEMO_MATCHES` out of `rest.ts` with a regex. Renaming or reformatting the constant silently breaks the build. Move the list to a JSON file both read.
- **The Autopsy stage effect** deliberately omits `n` and `playing` from its dependencies (eslint-disable at ~L224). That's OK, but `savedView` is module-level state (`stadium.ts:56`) that persists across goals and languages for the whole session. Intentional, but a custom camera from a goal at one end carries into the next goal. **Unverified** whether attack direction is normalised.
- `web/src/store/uiStore.ts:74` keeps a deprecated fan/analyst/studio mode "so old screens compile". Dead code paths remain (`Counterfactual.tsx`, `LiveMatch.tsx`, `StackTrace.tsx`, `RootCause.tsx`, `StudioScript.tsx`, the `frontend/` app). Prune them.
- `HANDOFF.md` is stale: it describes uncommitted work "on `main`" and commits `ebfcfd6` and `126e686`, while the branch is `match-analysis` at `4f4fcf5`.

### 29. LOW · Accuracy of football facts · Unverified
I didn't check these against an official source:
- Silva's goal "headed in Gallagher's corner".
- Akanji's "Bernardo's corner".
- Reece James "Off 58′".
- Haaland's foul at 20:25 with the penalty at 24:04.
- Sterling's goal as a "tap in".

The goal minutes on the Match page (25′, 29′, 37′, 45+1′, 47′, 67′, 86′, 90+5′) match the real match.

---

## Things that worked

- Type-check and all 59 tests pass. There were no console errors on any page during my session (apart from stale connection-refused entries from before the dev server started).
- No 404s on data fetches. Hash routing and `?demo` are whitelisted.
- The Autopsy numbers are internally consistent within each goal: trial bars = fixed/200, blame = prevented/Σprevented, rounding adds to 100. I checked all six traced goals.
- Hindi and Spanish are complete on the Autopsy and Match pages, apart from the 404.
- There is no horizontal page overflow at 375 px.

---

## Top 10 to fix first

1. **Stop presenting hand-set duel probabilities as "200 replays"** (Sterling goal; `defence_model.py` duels). Label or simulate them, and remove "measured, not guessed" until it's true.
2. **Use fan minutes everywhere** in the Autopsy and Explore (`stadium.ts:64` → `matchMinute`). "101:25 Palmer" and "53:31 Haaland" contradict the Match page.
3. **Reword "X% of the blame"** and the "move breaks down" fix line so they don't contradict "142 of 200 still score". Explain "As played < 100%".
4. **Add a `web/` CI job** (tsc, vitest, vite build, npm audit), ideally deploying Pages from CI rather than from a dirty local tree.
5. **Lazy-load the home 3D hero and stop fetching ~5 MB of JSON on the home page.** Three.js is modulepreloaded on every route.
6. **Fix the set-piece logic and copy** for Akanji and Silva ("keeping Akanji onside" on a corner, "build the attack", trace window 27 s before a corner header). Make the engine step match the actual mistake kinds.
7. **Verify Rodri's "fixed each defender … all 200 times" claim**. Emit `tested` only when defenders were actually tested.
8. **Make Back/Next/segment clicks respect Pause**, and give the verdict and fix steps enough time to read.
9. **Move `p-1008…p-1017` out of `public/`** into test fixtures (about 17 MB served for nothing), and prune the 17 stale gh-pages previews.
10. **Upgrade vite, vitest, postcss and i18next**; add pip-audit for Python. Also fix the small security items: React-render the hover tooltip instead of `innerHTML`, add a CSP meta tag, add an Origin check to the position editor, and gitignore `.claude/` and `HANDOFF.md`.
