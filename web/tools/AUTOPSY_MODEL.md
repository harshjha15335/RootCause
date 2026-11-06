# How the CHE–MCI showcase is built, and how far to trust it

The Goal Autopsy needs every player's position every second, but the showcase fixture only
provides the ball path and the events (passes, shots, duels) of Chelsea 4–4 Manchester City
(12 November 2023). This note says what is recorded, what is modelled, what is measured, and how the
results compare with the published analysis of the match. Where a goal has been checked against the
broadcast footage, its build-up follows the footage (see "Rebuilt from video").

Rebuild everything with `python web/tools/build_wlb_msb_showcase.py`, then check it with
`python web/tools/realism_check.py`.

## Recorded (from the fixture, unchanged)

- The ball, second by second, and the period.
- Every event: who passed to whom, from where to where, shots and their xG, duels.
- The score, scorers and assists of the eight goals.

## Modelled (`defence_model.py`)

The fixture's own player tracks stand still on placeholder spots, so every player's path is
rebuilt with the engine's off-ball model (`engine/movement.py`, weights in `config/weights.yaml`):

- **Players on the ball** are placed from the events: the passer, shooter or dueller at the event
  spot, the receiver where the pass ends, a carrier on the ball until his next touch (or, between
  events, the last receiver or the next passer). They set off in time to get there at a human pace;
  one too far to reach the ball runs to it instead of jumping. On screen the ball sits at the
  carrier's feet, ahead of him in the direction he runs. A ball running at a side's own goal is
  never at one of its players' feet: a defender alongside the carrier is marking him. The drawn ball and its streak are read on
  a fixed 0.04 s grid and smoothed over ±0.3 s (`src/lab/autopsy/ball.ts`), so they glide through
  the 1 Hz tracking's turns; display only, nothing measured or replayed reads them.
- **Possession** comes from the events (last pass or shot, turning over on misplaced passes; a
  save that falls straight back to the attackers stays their attack).
- **Team shapes** follow public tactical analysis of the real match, as coaches draw them (depth
  ahead of the back line, width across the pitch):
  - Chelsea: a narrow 4-2-3-1 with the ball (double pivot, right-back overlapping,
    left-back narrow, right winger rolling inside); a 4-4-2 mid-block without it, the number 8 up
    beside the striker to screen the opposing pivot.
  - Manchester City: a 3-2-4-1 with the ball in the first half (left centre-back stepping into
    midfield, two number 8s between the lines, wingers wide), a 4-3-3 after the break; a 4-4-2
    high press without it.
- **Defending rules** a coach would recognise: the back line steps up with the ball to the plan's
  height and drops when the man on the ball is unpressed ("closed ball, step up; open ball, drop")
  and to the penalty spot against crosses from wide; the nearest player presses, the next covers;
  defenders caught upfield sprint back; near goal each defender marks the attacker in his zone,
  goal-side; penalties set up by the laws (only taker and keeper in the area).
- **Attacking rules**: players off the ball stay onside; a runner waits on the offside line until
  the pass is played, then goes. A player who follows up a team-mate's shot waits for the shot
  the same way: a save or block that falls to him is judged like a pass.

## Rebuilt from video

- **24:04 (penalty)**, from the broadcast clip, match clock 20:08–20:25 (20:05–20:08, before the
  clip starts, read from the passes either side: Álvarez to Walker, who carries it up the right):
  Walker on the ball on the right with nobody near him, to Rodri unpressed, to Doku, who slips Bernardo down the line;
  Bernardo plays it back to Doku at the corner of the six-yard box, where Caicedo and James both go
  to him and collide (20:19). The ball breaks to Álvarez, back out to Bernardo, whose cross never
  reaches Haaland: Thiago Silva heads it over the bar at the six-yard line (20:25), with Haaland right
  behind him and Cucurella holding his shirt. The events and the ball path for those seconds are
  replaced with this play (`GOALS_INFO[...]["play"]`); a misplaced pass stays its side's ball until
  the other side touches it (`event_possession`), so the attack lasts until Silva's header.
- **Positions are measured, not guessed.** Seven key frames of the clip are calibrated to the pitch
  lines they show (box, six-yard box, D, posts, corner flag; a homography, under 0.6 m error), and
  each visible player's feet are mapped through it (`play["players"]`). Players move in straight
  lines between keyframes and ease back into the model over 3 s at either end (`place_measured`).
  Players out of shot, or with no part in the move, keep the model.
- **The position editor** (`python web/tools/position_editor.py`, a local page) shows any goal's
  seconds top-down; dragging a player or the ball saves a keyframe to
  `source/<match>/edits/<goal_id>.json`, which the next build lays over the measured ones (`apply_edits`).
- Its two mistakes are replayed 200 times each (`defence_model.analyse_penalty`): as played the
  penalty scores at its xG (0.76). With James covering instead of joining the challenge, Caicedo
  wins the ball in half the replays (a model assumption, `TACKLE_WIN_P`) and the attack dies there.
  With no hold, the cross is the chance it was before the foul (the engine's goal model at
  Haaland's spot, 0.10 xG).
- **The ball's flights** come from the events, either side's (`possession.flightsOf`): long balls and
  crosses go up, and a pass played from where and when a lofted ball comes down is a header, so the
  cross comes down to head height and Silva's clearance leaves from there. Every step's picture flies
  the same flights, the replays included, so the ball is never in the air in one step and on the
  grass in the next.

## Measured (what the site reports)

Everything the Autopsy shows is computed from those positions, never typed in:

- **Offside**: every completed pass in a goal's build-up, and every saved or blocked shot a
  team-mate follows up (judged when the shot was struck), with the receiver given the benefit of
  the doubt inside the second the ball was played (1 Hz data) and a 1 m tolerance.
- **Suspects**: a defender more than 4 m behind his back four's median (`debugger/chain.py`'s
  rule), or the defender responsible for an attacker by zone (the team's shape matched one-to-one
  to the attackers) who is 3 m or more off him when the ball reaches him. A lost runner is timed from when
  the gap opened in the final third, not from the moment the ball arrived.
- **Blame**: each suspect's fix (level with his line, or goal-side of his man from the start of
  the attack) is replayed 200 times against the recorded attack, with fresh noise in the defence;
  blame is each fix's share of the goals prevented.

## Realism check (`realism_check.py`)

| Measure | This match | Elite-match range |
|---|---|---|
| Team length with / without the ball | 36 m / 29 m | 35–55 / 25–42 |
| Team width with / without the ball | 48 m / 35 m | 40–62 / 30–50 |
| Back line without the ball, from own goal | 38 m | 25–50 |
| Distance per outfield player per 90 min | 10.6 km | 9–12.5 |
| Mean outfield speed | 2.0 m/s | 1.5–2.3 |
| Possession, home / away | 42 / 58 % | real match: 44 / 56 |
| Shots, home / away (events) | 16 / 14 | real match: 17 / 15 |
| xG, home / away (events) | 3.03 / 2.63 | real match: 3.16 / 2.64 |

About 37 player-seconds in the whole match are faster than 10.5 m/s; nearly all sit on a ball touch
where the fixture's events put consecutive touches further apart than anyone can run.

## Against the real match's published analysis

| Goal | Published analysis | Debugger |
|---|---|---|
| 24:04 penalty | Cucurella holds Haaland's shirt as Silva heads the cross clear | James ran into Caicedo going to Doku 40%; Cucurella's hold 60% (rebuilt from footage) |
| 28:24 corner header | Corner defending and the keeper; no single defender | No single fix stops it (196+ of 200 still score) |
| 36:24 far-post tap-in | Left-back's mistake in transition; right-back tracking the scorer | Walker lost Sterling 69%, Gvardiol behind his line 31% |
| 45:27 header from a recycled corner | Scorer unmarked | Gallagher lost Akanji 52%, Disasi behind his line 29%, Silva 19% |
| 53:31 far-post finish | Left-back too narrow; keeper palmed the cross | Cucurella lost Haaland 96% |
| 73:25 rebound | Keeper parried a long shot into the striker's path | Dias let Gallagher shoot from his zone (keepers are not modelled) |
| 92:34 deflected strike | Deflected in off a centre-back | No defender at fault; deflected off Silva |
| 101:25 penalty | Foul by a centre-back on a substitute | The foul: Dias on Broja (0.03 xG chance became a 0.76 penalty) |

## Limits worth knowing

- Positions are 1 Hz, so offside calls under about a metre are not made.
- Keepers and deflections are not modelled as mistakes; they are reported from the goal list.
- A penalty's autopsy replays the move up to the foul (the fixture's duel event), not the kick, and
  names the fouler as the mistake. Fouls are not put through the 200 replays.
- Shapes are hand-calibrated from published analysis, not fitted to tracking. With real tracking
  data the same debugger runs on the recorded positions and none of the modelling above is needed.
