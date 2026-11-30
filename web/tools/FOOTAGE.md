# Measuring a goal from its clip

`tools/footage.py` turns a broadcast clip of a goal into the players' positions the Autopsy draws
and the Debugger judges. Every camera angle in the clip is used, and each is checked against the others.

## Setup

`pip install ultralytics opencv-python scipy`, and the detector's weights: `yolov8s.pt` (22 MB) from
github.com/ultralytics/assets releases into `web/tools/models/` (git-ignored). Without them, set
`"detector": "colour"` in a spec to use the older kit-colour blobs.

## How players are found

A pretrained detector (YOLOv8s) boxes every person; the feet are the bottom of the box. Each box
gets a side from its shirt colour, learnt from the players named in the seed frame (no colour
ranges to tune, whatever the kits), so referees and stewards drop out and keepers are told apart
(`keeper`: the defending keeper, followed in front of his own goal). On 28:24's 41 hand-checked
players (`truth` in its spec), `python web/tools/footage.py bench <goal_id>` gives:

| | found within 1.5 m | median error | 90% within |
|---|---|---|---|
| kit-colour blobs | 30/41 (73%) | 0.32 m | 0.87 m |
| detector | 38/41 (93%) | 0.41 m | 0.72 m |

The three it misses are players merged into one box in the crowd at the header.

## For a new goal

1. Put the clip in the clips folder (`$ROOTCAUSE_CLIPS`, by default `Desktop/ROOTCAUSE`; clips stay out of git).
2. `python web/tools/footage.py sheet <goal_id>` makes a contact sheet, one frame a second, to see
   which angles the clip has and when.
3. Write `source/<match>/footage/<goal_id>.json` (28:24, `...-g2.json`, is the worked example):
   - `angles`: for each camera, the clip seconds it covers and `offset` (match second = clip
     second + offset; line two angles up on one event, such as the header).
   - `anchors`: frames where the pitch is pinned: corner `landmarks` (names in `LANDMARKS`),
     points along painted `lines` (`LINES`: six-yard line, edge of the box...), and, where a camera
     shows too few markings, `players` whose numbers are clear in it (placed by an angle already
     measured). Pick the points on a gridded frame; the fit reports its error in metres.
   - `seeds`: in one angle, once, each player's feet at one moment. Everyone is then followed from
     frame to frame by kit colour and position, never by reading shirt numbers (6 and 8 look alike
     from the high camera). Other angles are named by matching them to the first.
   - `extra`: points the detector cannot give (a runner merged with team-mates into one box),
     read by hand; `keeper`: the defending keeper's id.
   - `truth` (optional): feet picked by hand on a frame or two, for `bench`.
   - `calls`: the football only the footage settles: `marks` (attacker: defender, who was meant
     to mark whom) and `net` (where the ball went in).
   - `check`: moments to review.
4. `python web/tools/footage.py track <goal_id>` writes `<goal_id>.keys.json` and lists every
   player-second where two angles disagree by more than 2 m (over 4 m, neither is kept).
5. `python web/tools/build_wlb_msb_showcase.py` lays the keyframes and calls into the goal.
6. `python web/tools/footage.py check <goal_id>` draws the built positions back onto the footage
   (`<goal_id>.check.jpg`): a ring away from its player is a mistake to fix before anyone sees it.
   Review this sheet before publishing a preview, and send it with the preview.

The position editor (`tools/position_editor.py`) still corrects any single player afterwards.
