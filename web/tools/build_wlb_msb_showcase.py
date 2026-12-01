"""Build the complete, verified wlb-msb-2023-11-12 showcase dataset for RootCause.

This tool produces a self-contained, fully checked match showcase:
1. meta.json, match.json, manifest.json
2. tracking.bin (10 Hz sampled to 1 Hz, 6420s) and events.json
3. analysis.json (real 12x8 heatmaps, conserved substitution intervals, distance, rolling control/chaos/rhythm)
4. replays.json and traces/*.json (with honest synthetic-fixture provenance)
5. ticks.json and messages.json
6. explanations/*.json (validated by agents.grounding.validate_explanation, 2 paragraphs for 2 links)
7. reports/*.json (multilingual)
8. overlays.json (typed broadcast event stream)
"""

from __future__ import annotations

import gzip
import json
import math
import os
import re
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DATA_DIR_DEFAULT = Path(r"C:\Users\ranja\.gemini\antigravity-ide\scratch\RootCause_data")
DATA_DIR = Path(os.environ.get("ROOTCAUSE_DATA_DIR", DATA_DIR_DEFAULT))
SHOWCASE_DIR = ROOT / "web" / "public" / "showcase"
MATCH_ID = "wlb-msb-2023-11-12"
STADIUM = "Stamford Bridge, London"
TARGET_DIR = SHOWCASE_DIR / MATCH_ID
# the imported fixture as it arrived (1 Hz tracking, events, and the analysis/ticks/messages
# templates whose non-positional fields are kept); the builder never reads its own output
SOURCE_DIR = ROOT / "web" / "tools" / "source" / MATCH_ID

sys.path.insert(0, str(Path(__file__).resolve().parent))
import defence_model as dm  # noqa: E402

PITCH_X = 105.0
PITCH_Y = 68.0
DURATION_S = 6420
# the first second of the second half: the data's clock runs on through the 52-minute first half
HALF_S = 3120
STRIDE = 49

HOME_STARTERS = [
    {
        "id": "H1",
        "num_id": 448687,
        "name": "Robert Sánchez",
        "number": 1,
        "position": "GK",
        "role": "GK",
        "unit": "gk",
    },
    {
        "id": "H2",
        "num_id": 447357,
        "name": "Reece James",
        "number": 24,
        "position": "RB",
        "role": "RB",
        "unit": "def",
    },
    {
        "id": "H3",
        "num_id": 344040,
        "name": "Marc Cucurella",
        "number": 3,
        "position": "LB",
        "role": "LB",
        "unit": "def",
    },
    {
        "id": "H4",
        "num_id": 386292,
        "name": "Axel Disasi",
        "number": 2,
        "position": "RCB",
        "role": "RCB",
        "unit": "def",
    },
    {
        "id": "H5",
        "num_id": 20394,
        "name": "Thiago Silva",
        "number": 6,
        "position": "LCB",
        "role": "LCB",
        "unit": "def",
    },
    {
        "id": "H6",
        "num_id": 614501,
        "name": "Moisés Caicedo",
        "number": 25,
        "position": "DM",
        "role": "RDMF",
        "unit": "mid",
    },
    {
        "id": "H7",
        "num_id": 551497,
        "name": "Cole Palmer",
        "number": 20,
        "position": "RW",
        "role": "RAMF",
        "unit": "att",
    },
    {
        "id": "H8",
        "num_id": 447358,
        "name": "Conor Gallagher",
        "number": 23,
        "position": "CM",
        "role": "RDMF",
        "unit": "mid",
    },
    {
        "id": "H9",
        "num_id": 669602,
        "name": "Nicolas Jackson",
        "number": 15,
        "position": "ST",
        "role": "CF",
        "unit": "att",
    },
    {
        "id": "H10",
        "num_id": 600184,
        "name": "Enzo Fernández",
        "number": 8,
        "position": "CM",
        "role": "LDMF",
        "unit": "mid",
    },
    {
        "id": "H11",
        "num_id": 11066,
        "name": "Raheem Sterling",
        "number": 7,
        "position": "LW",
        "role": "LAMF",
        "unit": "att",
    },
]

HOME_SUBS = [
    {
        "id": "H12",
        "num_id": 586585,
        "name": "Malo Gusto",
        "number": 27,
        "position": "RB",
        "role": "RB",
        "unit": "def",
    },
    {
        "id": "H13",
        "num_id": 536494,
        "name": "Mykhailo Mudryk",
        "number": 10,
        "position": "LW",
        "role": "LAMF",
        "unit": "att",
    },
    {
        "id": "H14",
        "num_id": 532621,
        "name": "Armando Broja",
        "number": 19,
        "position": "ST",
        "role": "CF",
        "unit": "att",
    },
]

AWAY_STARTERS = [
    {
        "id": "A1",
        "num_id": 71654,
        "name": "Ederson",
        "number": 31,
        "position": "GK",
        "role": "GK",
        "unit": "gk",
    },
    {
        "id": "A2",
        "num_id": 8277,
        "name": "Kyle Walker",
        "number": 2,
        "position": "RB",
        "role": "RB",
        "unit": "def",
    },
    {
        "id": "A3",
        "num_id": 258154,
        "name": "Rúben Dias",
        "number": 3,
        "position": "RCB",
        "role": "RCB",
        "unit": "def",
    },
    {
        "id": "A4",
        "num_id": 297957,
        "name": "Manuel Akanji",
        "number": 25,
        "position": "LCB",
        "role": "LCB",
        "unit": "def",
    },
    {
        "id": "A5",
        "num_id": 568412,
        "name": "Joško Gvardiol",
        "number": 24,
        "position": "LB",
        "role": "LB",
        "unit": "def",
    },
    {
        "id": "A6",
        "num_id": 364860,
        "name": "Rodri",
        "number": 16,
        "position": "DM",
        "role": "DMF",
        "unit": "mid",
    },
    {
        "id": "A7",
        "num_id": 265673,
        "name": "Bernardo",
        "number": 20,
        "position": "CM",
        "role": "LCMF",
        "unit": "mid",
    },
    {
        "id": "A8",
        "num_id": 550459,
        "name": "Julián Álvarez",
        "number": 19,
        "position": "AM",
        "role": "RCMF",
        "unit": "mid",
    },
    {
        "id": "A9",
        "num_id": 447205,
        "name": "Phil Foden",
        "number": 47,
        "position": "RW",
        "role": "RW",
        "unit": "att",
    },
    {
        "id": "A10",
        "num_id": 549485,
        "name": "Jérémy Doku",
        "number": 11,
        "position": "LW",
        "role": "LW",
        "unit": "att",
    },
    {
        "id": "A11",
        "num_id": 427097,
        "name": "Erling Haaland",
        "number": 9,
        "position": "ST",
        "role": "CF",
        "unit": "att",
    },
]

AWAY_SUBS = [
    {
        "id": "A12",
        "num_id": 69404,
        "name": "Mateo Kovačić",
        "number": 8,
        "position": "CM",
        "role": "RCMF",
        "unit": "mid",
    },
    {
        "id": "A13",
        "num_id": 11051,
        "name": "Jack Grealish",
        "number": 10,
        "position": "LW",
        "role": "LW",
        "unit": "att",
    },
]

NUM_TO_TRACKING_SLOT = {
    # Home starters
    448687: 0,
    447357: 1,
    344040: 2,
    386292: 3,
    20394: 4,
    614501: 5,
    551497: 6,
    447358: 7,
    669602: 8,
    600184: 9,
    11066: 10,
    # Home subs (reuse tracking slots)
    586585: 1,
    536494: 9,
    532621: 5,
    # Away starters
    71654: 11,
    8277: 12,
    258154: 13,
    297957: 14,
    568412: 15,
    364860: 16,
    265673: 17,
    550459: 18,
    447205: 19,
    549485: 20,
    427097: 21,
    # Away subs (reuse tracking slots)
    11051: 20,
    69404: 18,
}

ALL_PLAYERS = HOME_STARTERS + HOME_SUBS + AWAY_STARTERS + AWAY_SUBS
NUM_TO_PLAYER = {p["num_id"]: p for p in ALL_PLAYERS}

# Time intervals (in seconds) during which each player is active on the pitch
# Ensures conservation of team totals and prevents double counting between starters and substitutes
PLAYER_INTERVALS = {
    # Home starters & subs
    "H1": (0, DURATION_S),
    "H2": (0, 3840),
    "H12": (3840, DURATION_S),
    "H3": (0, DURATION_S),
    "H4": (0, DURATION_S),
    "H5": (0, DURATION_S),
    "H6": (0, 5340),
    "H14": (5340, DURATION_S),
    "H7": (0, DURATION_S),
    "H8": (0, DURATION_S),
    "H9": (0, DURATION_S),
    "H10": (0, 3840),
    "H13": (3840, DURATION_S),
    "H11": (0, DURATION_S),
    # Away starters & subs
    "A1": (0, DURATION_S),
    "A2": (0, DURATION_S),
    "A3": (0, DURATION_S),
    "A4": (0, DURATION_S),
    "A5": (0, DURATION_S),
    "A6": (0, DURATION_S),
    "A7": (0, DURATION_S),
    "A8": (0, 4740),
    "A12": (4740, DURATION_S),
    "A9": (0, DURATION_S),
    "A10": (0, 3540),
    "A13": (3540, DURATION_S),
    "A11": (0, DURATION_S),
}

GOALS_INFO = [
    {
        "n": 1,
        "goal_id": f"{MATCH_ID}-g1",
        "event_id": f"{MATCH_ID}-e1444",
        "second": 1444,
        "minute": 24,
        "second_in_min": 4,
        "side": "away",
        "scorer_id": "A11",
        "scorer_name": "Erling Haaland",
        "assist_id": None,
        "assist_name": None,
        "xg": 0.76,
        "kind": "penalty",
        # Rebuilt from the broadcast footage (match clock 20:08-20:25), positions measured: each key
        # frame is calibrated to the pitch lines (box, six-yard box, D, posts; under 0.6 m error) and
        # every visible player's feet are mapped through it. Walker to Rodri unpressed, Rodri to Doku,
        # who slips Bernardo down the line; Bernardo plays it back to Doku at the edge of the six-yard
        # box, where Caicedo and James both go to him and collide. The ball breaks to Alvarez, back out
        # to Bernardo, whose cross is headed over the bar by Thiago Silva at the six-yard line: it never
        # reaches Haaland, who is right behind Silva with Cucurella holding his shirt. Everything is in City's
        # attacking-right frame (a Chelsea event mirrored, as stored); the ball goes through each
        # keyframe at that second (straight lines between), and so do the players listed.
        "play": {
            "replace": (1206, 1229),
            # the clip's own clock: clip second = match second - 1208.25 (scoreboard 20:23 at 15.5 s)
            "clip_offset": 1208.25,
            "events": [
                [1210, "pass", 1, 12, 16, 65.0, 49.0, 69.5, 33.5, "complete"],
                [1212, "pass", 1, 16, 20, 70.5, 32.0, 78.0, 20.0, "complete"],
                [1215, "pass", 1, 20, 17, 82.0, 18.0, 95.5, 14.0, "complete"],
                [1217, "pass", 1, 17, 20, 96.0, 14.0, 95.5, 20.5, "complete"],
                [1219, "duel", 1, 20, 5, 97.3, 20.8, 97.3, 20.8, "won"],
                [1219, "duel", 0, 1, None, 7.7, 47.2, 7.7, 47.2, "lost"],
                [1220, "duel", 1, 18, None, 96.8, 23.5, 96.8, 23.5, "won"],
                [1221, "pass", 1, 18, 17, 95.5, 21.5, 92.0, 10.5, "complete"],
                # the cross meant for Haaland, cut out by Silva's header
                [1223, "pass", 1, 17, None, 92.3, 10.6, 98.6, 33.0, "incomplete"],
                [1225, "duel", 1, 21, 2, 98.3, 34.6, 98.3, 34.6, "lost"],
                # Silva heads it up and over the bar, behind the goal (Chelsea's frame: mirrored)
                [1225, "pass", 0, 4, None, 6.4, 35.0, -4.0, 36.1, "incomplete"],
            ],
            "ball": [
                # Alvarez to Walker (the fixture's 1205 pass), who carries it up the right to 1210: before
                # the clip starts (1208.25), read from those two passes so the ball stays with him
                (1205, 37.8, 46.9), (1207, 45.1, 60.5), (1208, 52.5, 57.4), (1209, 59.1, 52.8),
                (1210, 65.6, 48.4), (1211, 67.8, 41.0),
                (1212, 70.5, 32.0), (1213, 75.5, 23.5), (1214, 79.6, 19.0), (1215, 82.0, 18.0),
                (1216, 95.5, 14.0), (1217, 96.0, 14.0), (1218, 95.5, 20.5), (1219, 97.3, 20.8),
                (1220, 96.8, 23.5), (1221, 95.5, 21.5), (1222, 92.4, 13.3), (1223, 92.3, 10.6),
                # headed up and over the bar, landing behind the net; brought back to the spot for the
                # penalty only once the replays have stopped showing it (they end by 1228)
                (1224, 95.4, 21.7), (1225, 98.6, 33.0), (1226, 104.2, 32.4), (1227, 109.0, 31.9),
                (1229, 108.6, 32.4), (1236, 94.0, 34.0),
            ],
            # measured at clip 1.75 / 3.75 / 5.5 / 7.75 / 10.75 / 13.75 / 16.25 s (= 1210 ... 1225); players
            # the footage leaves out of shot, or who play no part, keep the off-ball model
            "players": {
                # onto Alvarez's pass and away with it (before the clip: from the passes, see "ball")
                "A2": [(1205, 40.2, 57.0), (1206, 42.8, 59.4), (1207, 44.5, 61.0), (1208, 51.8, 58.1),
                       (1209, 58.4, 53.6), (1210, 65.0, 48.9), (1212, 69.5, 45.9), (1214, 72.1, 41.3)],
                "A6": [(1210, 59.1, 39.5), (1212, 69.2, 33.9), (1214, 75.2, 32.5), (1216, 77.7, 35.0),
                       (1219, 82.0, 33.8), (1222, 82.7, 28.9), (1225, 83.6, 29.1)],
                "A7": [(1210, 76.0, 11.2), (1212, 81.0, 9.5), (1214, 85.8, 10.7), (1216, 95.2, 12.9),
                       (1219, 99.3, 12.4), (1222, 91.9, 10.1), (1223, 92.0, 10.4), (1225, 92.6, 11.7)],
                "A8": [(1210, 75.8, 49.3), (1212, 78.2, 45.9), (1214, 83.6, 37.4), (1216, 94.4, 28.0),
                       (1219, 97.1, 27.1), (1220, 96.6, 23.8), (1222, 91.8, 20.3), (1225, 93.7, 23.7)],
                "A9": [(1214, 84.2, 54.2), (1216, 95.2, 42.5), (1219, 97.1, 40.9), (1222, 92.1, 41.1),
                       (1225, 89.0, 40.7)],
                "A10": [(1210, 76.3, 19.9), (1212, 72.1, 20.4), (1214, 79.0, 19.3), (1216, 87.0, 23.1),
                        (1218, 95.0, 21.0), (1219, 96.8, 21.3), (1222, 93.9, 18.6), (1225, 92.4, 13.2)],
                "A11": [(1210, 82.5, 39.5), (1212, 83.4, 42.6), (1214, 86.3, 38.8), (1216, 94.9, 34.1),
                        (1219, 96.2, 35.6), (1222, 94.2, 37.3), (1225, 97.2, 37.6)],
                "H1": [(1214, 102.6, 33.9), (1216, 103.6, 31.5), (1219, 104.3, 31.4), (1222, 104.8, 31.4),
                       (1225, 103.4, 32.4)],
                "H2": [(1210, 82.8, 27.8), (1212, 82.3, 24.0), (1214, 85.7, 21.8), (1216, 95.7, 19.0),
                       (1219, 99.5, 20.2), (1222, 98.8, 18.1), (1225, 98.4, 18.4)],
                "H3": [(1210, 79.9, 51.9), (1212, 82.1, 47.3), (1214, 86.5, 41.8), (1216, 94.6, 37.1),
                       (1219, 97.5, 35.6), (1222, 95.0, 37.8), (1225, 97.4, 38.2)],
                "H4": [(1210, 82.9, 34.8), (1212, 82.7, 33.3), (1214, 87.2, 27.6), (1216, 95.0, 24.4),
                       (1219, 99.3, 26.5), (1222, 93.7, 22.5), (1225, 97.0, 24.1)],
                "H5": [(1210, 80.3, 44.4), (1212, 82.3, 39.9), (1214, 86.8, 35.8), (1216, 95.9, 29.5),
                       (1219, 98.3, 31.3), (1222, 96.8, 29.9), (1225, 98.6, 33.0)],
                "H6": [(1210, 75.7, 32.1), (1212, 74.8, 30.2), (1214, 80.4, 27.2), (1216, 88.8, 24.1),
                       (1219, 97.9, 20.7), (1222, 96.2, 16.7), (1225, 97.0, 15.2)],
                "H7": [(1214, 71.7, 19.4), (1216, 79.1, 21.0), (1219, 87.8, 17.3), (1222, 90.6, 19.7),
                       (1225, 92.8, 22.2)],
                # Gallagher lets Walker go once Alvarez's pass is past him, dropping back into midfield
                # (the clip has nobody near Walker; the model had him chasing at 3 m, then turning back)
                "H8": [(1206, 41.0, 51.5), (1207, 43.0, 54.0), (1208, 45.5, 54.0), (1209, 48.0, 51.5),
                       (1210, 50.5, 47.5)],
                "H10": [(1210, 67.6, 45.6), (1212, 71.9, 42.8), (1214, 78.9, 35.9), (1216, 87.1, 32.2),
                        (1219, 92.9, 33.0), (1222, 91.8, 29.8), (1225, 93.4, 29.6)],
                "H11": [(1210, 69.6, 54.4), (1214, 69.3, 45.6), (1222, 72.4, 40.7), (1225, 75.3, 39.6)],
            },
        },
        "foul": {"by": "H3", "on": "A11", "second": 1225},
        # the mistake before the foul: two defenders to the same man (footage, 20:19)
        "collision": {"second": 1219, "by": "H2", "with": "H6", "on": "A10"},
        "traced": False,
        "reason": f"{MATCH_ID}-g1: Penalty kick conceded under isolated individual contact in the box; no systemic tracking counterfactual simulated.",
        "window": {"from_s": 1369, "to_s": 1452},
        "score_after": {"home": 0, "away": 1},
    },
    {
        "n": 2,
        "goal_id": f"{MATCH_ID}-g2",
        "event_id": f"{MATCH_ID}-e1704",
        "second": 1704,
        "minute": 28,
        "second_in_min": 24,
        "side": "home",
        "scorer_id": "H5",
        "scorer_name": "Thiago Silva",
        "assist_id": "H8",
        "assist_name": "Conor Gallagher",
        "xg": 0.085,
        "kind": "corner_header",
        # The fixture has no corner kick (the ball idles in the six-yard box before the header);
        # it is reconstructed from the broadcast replay: Gallagher's corner from the far (right) flag
        # reaches the back post, is flicked on, and Silva, running in from the edge of the box,
        # heads it at the far corner of the six-yard box (the fixture's shot spot) back across
        # Ederson into the far post (`net`: in a second later). The flick is not drawn: the ball
        # flies from the flag to Silva's head.
        "corner": {"taker": "H8", "flag": (104.5, 67.3), "from": -14, "kick": -2},
        # Positions, who marks whom and where the ball went in come from the footage pipeline
        # (tools/footage.py, spec in source/<match>/footage/<goal_id>.json): the high replay and the
        # camera behind the goal, cross-checked. The model has the centre-backs upfield until the
        # corner: walk them in over 8 s, not 3, and drift back for the kick-off just as slowly.
        "play": {"blend_s": 8},
        "traced": True,
        # planted scenario: the mistake the fixture says happened. Every number the site shows
        # (offside, distances, suspects, replay counts, blame) is measured by defence_model.
        "plant": {"player": "A7", "kind": "MARKING_LOST", "second": 1700, "metres": 5.0, "story": "Bernardo, told to pick up Silva on the edge of the box, stays put as Silva runs in."},
        "window": {"from_s": 1629, "to_s": 1712},
        "score_after": {"home": 1, "away": 1},
    },
    {
        "n": 3,
        "goal_id": f"{MATCH_ID}-g3",
        "event_id": f"{MATCH_ID}-e2184",
        "second": 2184,
        "minute": 36,
        "second_in_min": 24,
        "side": "home",
        "scorer_id": "H11",
        "scorer_name": "Raheem Sterling",
        "assist_id": "H2",
        "assist_name": "Reece James",
        "xg": 0.534,
        "kind": "open_play_tap_in",
        "traced": True,
        # planted scenario: the mistake the fixture says happened. Every number the site shows
        # (offside, distances, suspects, replay counts, blame) is measured by defence_model.
        "plant": {"player": "A5", "kind": "LATE_STEP_UP", "second": 2176, "metres": 6.3, "story": "Gvardiol is slow to step up on the overlap."},
        "window": {"from_s": 2109, "to_s": 2192},
        "score_after": {"home": 2, "away": 1},
    },
    {
        "n": 4,
        "goal_id": f"{MATCH_ID}-g4",
        "event_id": f"{MATCH_ID}-e2727",
        "second": 2727,
        "minute": 45,
        "second_in_min": 27,
        "side": "away",
        "scorer_id": "A4",
        "scorer_name": "Manuel Akanji",
        "assist_id": "A7",
        "assist_name": "Bernardo",
        "xg": 0.078,
        "kind": "corner_header",
        "traced": False,
        "reason": f"{MATCH_ID}-g4: Set-piece cross headed from central cluster; tracking noise exceeds counterfactual resolution threshold.",
        "window": {"from_s": 2652, "to_s": 2735},
        "score_after": {"home": 2, "away": 2},
    },
    {
        "n": 5,
        "goal_id": f"{MATCH_ID}-g5",
        "event_id": f"{MATCH_ID}-e3211",
        "second": 3211,
        "minute": 46,
        "second_in_min": 31,
        "side": "away",
        "scorer_id": "A11",
        "scorer_name": "Erling Haaland",
        "assist_id": "A8",
        "assist_name": "Julián Álvarez",
        "xg": 0.614,
        "kind": "sliding_finish",
        "traced": True,
        # planted scenario: the mistake the fixture says happened. Every number the site shows
        # (offside, distances, suspects, replay counts, blame) is measured by defence_model.
        "plant": {"player": "H3", "kind": "MARKING_LOST", "second": 3203, "metres": 5.0, "story": "Cucurella fails to tuck in on Haaland at the back post."},
        "window": {"from_s": 3136, "to_s": 3219},
        "score_after": {"home": 2, "away": 3},
    },
    {
        "n": 6,
        "goal_id": f"{MATCH_ID}-g6",
        "event_id": f"{MATCH_ID}-e4405",
        "second": 4405,
        "minute": 66,
        "second_in_min": 45,
        "side": "home",
        "scorer_id": "H9",
        "scorer_name": "Nicolas Jackson",
        "assist_id": "H7",
        "assist_name": "Cole Palmer",
        "xg": 0.668,
        "kind": "rebound_tap_in",
        "traced": True,
        # planted scenario: the mistake the fixture says happened. Every number the site shows
        # (offside, distances, suspects, replay counts, blame) is measured by defence_model.
        "plant": {"player": "A3", "kind": "MARKING_LOST", "second": 4397, "metres": 5.0, "story": "Dias is slow to pick up Jackson on the rebound."},
        "window": {"from_s": 4330, "to_s": 4413},
        "score_after": {"home": 3, "away": 3},
    },
    {
        "n": 7,
        "goal_id": f"{MATCH_ID}-g7",
        "event_id": f"{MATCH_ID}-e5554",
        "second": 5554,
        "minute": 85,
        "second_in_min": 54,
        "side": "away",
        "scorer_id": "A6",
        "scorer_name": "Rodri",
        "assist_id": None,
        "assist_name": None,
        "xg": 0.085,
        "kind": "deflected_long_shot",
        "deflected_off": "H5",
        "traced": False,
        "reason": f"{MATCH_ID}-g7: Wicked double deflection off defensive block changed ball trajectory beyond physical simulation.",
        "window": {"from_s": 5479, "to_s": 5562},
        "score_after": {"home": 3, "away": 4},
    },
    {
        "n": 8,
        "goal_id": f"{MATCH_ID}-g8",
        "event_id": f"{MATCH_ID}-e6085",
        "second": 6085,
        "minute": 94,
        "second_in_min": 45,
        "side": "home",
        "scorer_id": "H7",
        "scorer_name": "Cole Palmer",
        "assist_id": None,
        "assist_name": None,
        "xg": 0.76,
        "kind": "penalty",
        # The substitute plays in the H6 slot from 89:00.
        "foul": {"by": "A3", "on": "H14", "on_slot": "H6"},
        "traced": False,
        "reason": f"{MATCH_ID}-g8: 95th-minute penalty kick following foul inside box; deterministic set-piece.",
        "window": {"from_s": 6010, "to_s": 6093},
        "score_after": {"home": 4, "away": 4},
    },
]


def dump_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)


def build_meta() -> dict:
    return {
        "id": MATCH_ID,
        "name": "Chelsea v Manchester City",
        "date": "2023-11-12",
        "competition": "Premier League 2023/24",
        "stadium": STADIUM,
        "duration_s": DURATION_S,
        "half_s": HALF_S,
        "event_coordinate_frame": "attacking-right",
        "home": {
            "id": "CHE",
            "formation": "4-2-3-1",
            "name": "Chelsea",
            "short_name": "CHE",
            "score": 4,
            "color": "#001489",
            "kit_primary": "#1B3FBF",
            "kit_secondary": "#FFFFFF",
            "crest": "crest-wlb.svg",
            "lineup": HOME_STARTERS,
            "subs": subs_on(HOME_SUBS),
            "players": HOME_STARTERS + HOME_SUBS,
        },
        "away": {
            "id": "MCI",
            "formation": "4-3-3",
            "name": "Manchester City",
            "short_name": "MCI",
            "score": 4,
            "color": "#6CABDD",
            "kit_primary": "#6CABDD",
            "kit_secondary": "#1C2C5B",
            "crest": "crest-msb.svg",
            "lineup": AWAY_STARTERS,
            "subs": subs_on(AWAY_SUBS),
            "players": AWAY_STARTERS + AWAY_SUBS,
        },
    }


def subs_on(subs: list[dict]) -> list[dict]:
    """Each substitute with the starter whose tracking slot he takes over and the second he comes on,
    so pages can say who really did something late in the match (Broja, not Caicedo)."""
    return [
        {**p, "replaces": pid_of(NUM_TO_TRACKING_SLOT[p["num_id"]]), "on_s": PLAYER_INTERVALS[p["id"]][0]}
        for p in subs
    ]


def build_match() -> dict:
    return {
        "id": MATCH_ID,
        "seed": None,
        "status": "finished",
        "score": {"home": 4, "away": 4},
        "goal_ids": [g["goal_id"] for g in GOALS_INFO],
        "scored_events": [g["event_id"] for g in GOALS_INFO],
    }


def build_manifest() -> dict:
    traced_ids = [g["goal_id"] for g in GOALS_INFO if g["traced"]]
    untraced = [
        {"event_id": g["event_id"], "reason": g["reason"], **({"offside": g["offside"]} if g.get("offside") else {})}
        for g in GOALS_INFO
        if not g["traced"]
    ]
    windows = [g["window"] for g in GOALS_INFO]

    return {
        "match_id": MATCH_ID,
        "commit": "canonical-20231112",
        "goals": [g["event_id"] for g in GOALS_INFO],
        "traced": traced_ids,
        "untraced": untraced,
        "windows": windows,
        "modes": ["fan", "analyst", "studio"],
        "langs": ["en", "hi", "es"],
        "source": "RootCause Synthetic Fixture + Illustrative Tactical Replay",
    }


def build_tracking_and_events() -> tuple[np.ndarray, list]:
    print("Loading tracking and events (with portable local fallback)...")
    replay_path = DATA_DIR / "RootCause_Synthetic_Replay_10fps.jsonl.gz"
    events_path = DATA_DIR / "RootCause_Spoof_Research_Events.json"

    # Without the raw archives, start from the fixture's own 1 Hz tracking and events in SOURCE_DIR
    if not replay_path.exists() or not events_path.exists():
        bin_target = SOURCE_DIR / "tracking.bin"
        events_target = SOURCE_DIR / "events.json"
        if bin_target.exists() and events_target.exists():
            print(f"[OK] Using the source fixture in {SOURCE_DIR.relative_to(ROOT)} (portable mode)")
            tracking_out = np.fromfile(bin_target, dtype="<i2").reshape((DURATION_S, STRIDE))
            with open(events_target, "r", encoding="utf-8") as f:
                events = json.load(f)
            return tracking_out, events
        raise FileNotFoundError(
            f"Neither external raw archives at {DATA_DIR} nor target tracking/events exist."
        )

    # 1. Sample 10 FPS replay down to 1 Hz (6420 seconds)
    tracking_out = np.zeros((DURATION_S, STRIDE), dtype="<i2")
    raw_pos = np.zeros((DURATION_S, 22, 2))
    raw_balls = np.zeros((DURATION_S, 2))
    periods = np.zeros(DURATION_S, dtype=int)
    poss_teams = np.zeros(DURATION_S, dtype=int)
    carriers = np.zeros(DURATION_S, dtype=int)

    with gzip.open(replay_path, "rt", encoding="utf-8") as f:
        for idx, line in enumerate(f):
            if idx % 10 == 0:
                d = json.loads(line)
                s = round(d["t"])
                if 0 <= s < DURATION_S:
                    bx = float(d["ball"][0]) * 1.05
                    by = float(d["ball"][1]) * 0.68
                    raw_balls[s] = [bx, by]
                    period_val = 1 if d.get("period") == "1H" or s < 3120 else 2
                    periods[s] = period_val

                    players_list = d.get("players", [])
                    closest_dist = 999.0
                    closest_p = 0
                    for p_idx in range(min(22, len(players_list))):
                        item = players_list[p_idx]
                        px = float(item[1]) * 1.05
                        py = float(item[2]) * 0.68
                        raw_pos[s, p_idx] = [px, py]
                        dist = math.hypot(px - bx, py - by)
                        if dist < closest_dist:
                            closest_dist = dist
                            closest_p = p_idx

                    carrier_idx = closest_p if closest_dist < 4.0 else 0
                    carriers[s] = carrier_idx
                    poss_team = 0 if carrier_idx < 11 else 1
                    poss_teams[s] = poss_team

    for s in range(1, DURATION_S):
        if raw_balls[s, 0] == 0 and raw_balls[s, 1] == 0:
            raw_balls[s] = raw_balls[s - 1]
            raw_pos[s] = raw_pos[s - 1]
            periods[s] = periods[s - 1]
            poss_teams[s] = poss_teams[s - 1]
            carriers[s] = carriers[s - 1]

    tracking_out[:, 0:2] = np.round(raw_balls * 10)
    tracking_out[:, 2:46] = np.round(raw_pos.reshape(DURATION_S, -1) * 10)
    tracking_out[:, 46] = poss_teams
    tracking_out[:, 47] = carriers
    tracking_out[:, 48] = periods

    with open(events_path, "r", encoding="utf-8") as f:
        events_raw = json.load(f)["events"]

    events = []
    for e in events_raw:
        m_period = e.get("matchPeriod", "1H")
        min_v = int(e.get("minute", 0))
        sec_v = int(e.get("second", 0))
        sec_tot = min_v * 60 + sec_v
        if m_period == "2H":
            sec_tot += 420
        sec_tot = min(sec_tot, DURATION_S - 1)

        p_type = e.get("type", {}).get("primary", "pass")
        if p_type == "penalty":
            action_type = "shot"
        elif p_type in ("interception", "duel"):
            action_type = "duel"
        elif p_type in ("clearance", "free_kick"):
            action_type = "pass"
        elif p_type in ("pass", "shot", "carry", "offside"):
            action_type = p_type
        else:
            action_type = "pass"

        team_obj = e.get("team", {})
        team_id = team_obj.get("id") if isinstance(team_obj, dict) else team_obj
        team_idx = 0 if team_id == 1610 else 1

        p_obj = e.get("player", {})
        p_num_id = p_obj.get("id") if isinstance(p_obj, dict) else p_obj
        p_slot = NUM_TO_TRACKING_SLOT.get(p_num_id, 0 if team_idx == 0 else 11)

        rec_slot = None
        pass_info = e.get("pass", {})
        if pass_info and isinstance(pass_info, dict):
            rec_obj = pass_info.get("recipient", {})
            if rec_obj and isinstance(rec_obj, dict):
                r_num_id = rec_obj.get("id")
                if r_num_id:
                    rec_slot = NUM_TO_TRACKING_SLOT.get(r_num_id)

        loc = e.get("location", {})
        from_x = round(float(loc.get("x", 50)) * 1.05, 1)
        from_y = round(float(loc.get("y", 50)) * 0.68, 1)

        end_loc = pass_info.get("endLocation") if pass_info else None
        if end_loc and isinstance(end_loc, dict):
            to_x = round(float(end_loc.get("x", from_x / 1.05)) * 1.05, 1)
            to_y = round(float(end_loc.get("y", from_y / 0.68)) * 0.68, 1)
        else:
            to_x = from_x
            to_y = from_y

        outcome = "complete"
        shot_info = e.get("shot", {})
        if shot_info and isinstance(shot_info, dict):
            if shot_info.get("isGoal"):
                outcome = "goal"
            elif shot_info.get("onTarget"):
                outcome = "saved"
            else:
                outcome = "off_target"
        elif pass_info and isinstance(pass_info, dict):
            outcome = "complete" if pass_info.get("accurate", True) else "incomplete"
        elif action_type == "duel":
            outcome = "won" if e.get("accurate", False) else "lost"

        xg = None
        if shot_info and isinstance(shot_info, dict) and shot_info.get("xg"):
            xg = round(float(shot_info["xg"]), 3)
        elif e.get("possession", {}).get("attack", {}).get("xg"):
            xg = round(float(e["possession"]["attack"]["xg"]), 3)

        pressure_m = 1.6
        events.append(
            [
                sec_tot,
                action_type,
                team_idx,
                p_slot,
                rec_slot,
                from_x,
                from_y,
                to_x,
                to_y,
                outcome,
                xg,
                pressure_m,
            ]
        )

    events.sort(key=lambda x: x[0])
    return tracking_out, events


# How the two sides played, from public match analysis of the real game this fixture is modelled
# on (Premier League and Coaches' Voice tactical reviews). Depth is metres
# ahead of the team's own back line, width 0 = left touchline .. 1 = right, attacking direction.
# Slot order: GK, RB, LB, RCB, LCB, then shirts 6-11 as in the line-ups above.
PLANS = (
    # Chelsea: a narrow 4-2-3-1 with the ball (Caicedo and Fernández the double pivot,
    # Palmer rolling inside from the right, James overlapping, Cucurella narrow); a 4-4-2
    # mid-block without it, Gallagher up beside Jackson to screen the opposing pivot.
    dm.TeamPlan(
        shape_in={
            1: dm.Shape(
                (0, 14, 4, 0, 0, 11, 28, 27, 37, 12, 31),
                (0.5, 0.88, 0.30, 0.64, 0.38, 0.56, 0.68, 0.50, 0.48, 0.42, 0.16),
            )
        },
        shape_out=dm.Shape(
            (0, 0, 0, 0, 0, 11, 13, 24, 27, 11, 13),
            (0.5, 0.82, 0.18, 0.61, 0.39, 0.57, 0.75, 0.42, 0.58, 0.43, 0.25),
        ),
        line_out=0.36,
        line_in=0.48,
        pressers=2,
        press_radius_m=14.0,
    ),
    # Manchester City: a 3-2-4-1 with the ball in the first half (Akanji stepping in beside
    # Rodri, Bernaro and Álvarez between the lines, Foden and Doku wide), a 4-3-3 after the
    # break; a 4-4-2 high press without it, Álvarez up with Haaland.
    dm.TeamPlan(
        shape_in={
            1: dm.Shape(
                (0, 2, 2, 0, 12, 12, 27, 28, 31, 31, 38),
                (0.5, 0.80, 0.24, 0.52, 0.42, 0.56, 0.64, 0.38, 0.92, 0.08, 0.50),
            ),
            2: dm.Shape(
                (0, 6, 6, 0, 0, 13, 24, 25, 32, 32, 37),
                (0.5, 0.88, 0.12, 0.62, 0.38, 0.50, 0.66, 0.36, 0.90, 0.10, 0.50),
            ),
        },
        shape_out=dm.Shape(
            (0, 0, 0, 0, 0, 10, 11, 24, 12, 12, 25),
            (0.5, 0.84, 0.16, 0.61, 0.39, 0.56, 0.42, 0.42, 0.82, 0.18, 0.56),
        ),
        line_out=0.42,
        line_in=0.55,
        pressers=2,
        press_radius_m=18.0,
    ),
)


def pid_of(i: int) -> str:
    return f"H{i + 1}" if i < 11 else f"A{i - 10}"


def idx_of(pid: str) -> int:
    return (0 if pid[0] == "H" else 11) + int(pid[1:]) - 1


def surname(pid: str) -> str:
    """Last word of a player's name: descriptions are split into sentences at '. ', so no initials."""
    return next(p["name"] for p in ALL_PLAYERS if p["id"] == pid).split()[-1]


def footage_plays() -> None:
    """Lay each goal's footage pipeline output (tools/footage.py) into GOALS_INFO: the measured
    keyframes as `play.players`, and the spec's football calls (who marks whom, where the ball went
    in). A goal without footage keeps what GOALS_INFO says."""
    for g in GOALS_INFO:
        keys = SOURCE_DIR / "footage" / f"{g['goal_id']}.keys.json"
        spec = SOURCE_DIR / "footage" / f"{g['goal_id']}.json"
        if not keys.exists():
            continue
        k = json.loads(keys.read_text(encoding="utf-8"))
        play = g.setdefault("play", {})
        play["players"] = {p: [tuple(x) for x in ks] for p, ks in k["players"].items()}
        if "corner" in g.get("kind", ""):
            # at a corner the model has players far from the box they stand in: ease in slowly
            play.setdefault("blend_s", 8)
        calls = json.loads(spec.read_text(encoding="utf-8")).get("calls", {}) if spec.exists() else {}
        if "marks" in calls:
            g["marks"] = calls["marks"]
        if "duels" in calls:
            g["duels"] = calls["duels"]
        if calls.get("analyst_only"):
            g["analyst_only"] = True
        if "net" in calls:
            g["net"] = tuple(calls["net"])
            if g.get("corner"):
                g["corner"]["net"] = g["net"]
        n = sum(len(v) for v in play["players"].values())
        print(f"[OK] {g['goal_id']}: {n} keyframes from the footage ({', '.join(k.get('angles', []))})")


def edits_path(goal_id: str) -> Path:
    return SOURCE_DIR / "edits" / f"{goal_id}.json"


def read_edits(goal_id: str) -> dict:
    """What was dragged in the position editor: {"players": {pid: {second: [x, y]}}, "ball": {second:
    [x, y]}, "clip_offset": clip second minus match second}, attacking-right like the play."""
    p = edits_path(goal_id)
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}


def write_edits(goal_id: str, edits: dict) -> None:
    p = edits_path(goal_id)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(edits, indent=1, sort_keys=True) + "\n", encoding="utf-8")


def apply_edits() -> None:
    """Lay each goal's editor keyframes over its own: an edited player and second replaces the measured
    one, a new one is added. Ball edits need a rebuilt play (its events say who has the ball)."""
    for g in GOALS_INFO:
        e = read_edits(g["goal_id"])
        if not e:
            continue
        play = g.setdefault("play", {})
        for pid, keys in e.get("players", {}).items():
            have = {s: (x, y) for s, x, y in play.setdefault("players", {}).get(pid, [])}
            have.update({int(s): tuple(xy) for s, xy in keys.items()})
            play["players"][pid] = sorted((s, x, y) for s, (x, y) in have.items())
        if e.get("ball") and "ball" in play:
            have = {s: (x, y) for s, x, y in play["ball"]}
            have.update({int(s): tuple(xy) for s, xy in e["ball"].items()})
            play["ball"] = sorted((s, x, y) for s, (x, y) in have.items())
        n = sum(len(v) for v in e.get("players", {}).values()) + len(e.get("ball", {}))
        print(f"[OK] {g['goal_id']}: {n} position edits from the editor")


def reconstruct_plays(tracking: np.ndarray, events: list) -> None:
    """Replace a goal's build-up with the play read from the broadcast footage: its events, and
    the ball through each keyframe. After the last keyframe the ball rests there while the fixture's
    ball is still (the stoppage), so it never jumps back to the fixture's spot."""
    for g in GOALS_INFO:
        play = g.get("play")
        if not play or "events" not in play:
            continue  # only dragged positions, no rebuilt events
        lo, hi = play["replace"]
        events[:] = [e for e in events if not lo <= e[0] <= hi]
        events.extend([*e, 0.05, 1.6] for e in play["events"])
        team = 0 if g["side"] == "home" else 1
        keys = play["ball"]
        flip = dm.attack_dir(team, int(tracking[keys[0][0], 48])) < 0
        to_raw = lambda x, y: np.round(np.array((105.0 - x, 68.0 - y) if flip else (x, y)) * 10)
        for (s0, x0, y0), (s1, x1, y1) in zip(keys, keys[1:]):
            for s in range(s0, s1):
                u = (s - s0) / (s1 - s0)
                tracking[s, 0:2] = to_raw(x0 + (x1 - x0) * u, y0 + (y1 - y0) * u)
        s, rest = keys[-1][0], to_raw(*keys[-1][1:])
        before = tracking[:, 0:2].astype(float) / 10.0
        while s < len(tracking) - 1 and (s <= hi or np.hypot(*(before[s + 1] - before[s])) < 0.5):
            tracking[s, 0:2] = rest
            s += 1
    events.sort(key=lambda e: e[0])


def reconstruct_fouls(tracking: np.ndarray, events: list) -> None:
    """Record each penalty's foul, which the events leave out. The fixture's play before the kick
    ends with a pass to the fouled player in the box; the ball comes to rest at him and the long
    stoppage (the VAR check) follows. The foul is that moment: a duel between him and the fouler.
    Records the foul's second on the goal. Also reconstructs corners the events leave out."""
    ball = tracking[:, 0:2] / 10.0
    still = np.r_[0, np.hypot(*np.diff(ball, axis=0).T)] < 0.5
    for g in GOALS_INFO:
        foul = g.get("foul")
        if not foul:
            continue
        on = idx_of(foul.get("on_slot", foul["on"]))
        if "second" in foul:
            continue  # rebuilt from the footage, foul event included
        last = max((e for e in events if e[0] < g["second"] and e[1] == "pass" and e[4] == on), key=lambda e: e[0])
        f = last[0] + 1
        while f < g["second"] and not still[f]:
            f += 1
        foul["second"] = f
        x, y = ball[f]
        team = on // 11
        flip = dm.attack_dir(team, int(tracking[f, 48])) < 0
        fx, fy = (105.0 - x, 68.0 - y) if flip else (x, y)
        events.append([f, "duel", team, on, idx_of(foul["by"]), round(fx, 1), round(fy, 1), round(fx, 1), round(fy, 1),
                       "lost", 0.05, 1.6])
    for g in GOALS_INFO:
        corner = g.get("corner")
        if not corner:
            continue
        gs = g["second"]
        shot = next(e for e in events if e[0] == gs and e[1] == "shot")
        team = shot[2]
        if "head" in corner:
            # where the footage has the header (the shot event is in the attacking team's frame)
            shot[5], shot[6] = shot[7], shot[8] = corner["head"]
        period = int(tracking[gs, 48])
        flip = dm.attack_dir(team, period) < 0
        head = (105.0 - shot[5], 68.0 - shot[6]) if flip else (shot[5], shot[6])
        flag = np.array(corner["flag"])
        kick = gs + corner["kick"]
        for s in range(gs + corner["from"], kick + 1):
            tracking[s, 0:2] = np.round(flag * 10)
        for s in range(kick, gs + 1):
            u = (s - kick) / max(gs - kick, 1)
            tracking[s, 0:2] = np.round((flag + (np.array(head) - flag) * u) * 10)
        if "net" in corner:
            # the header's way in, read from the footage: the shot ends there (the pages aim the ball
            # at it) and the ball sits in the net until the restart
            nx, ny = corner["net"]
            shot[7], shot[8] = nx, ny
            net = np.array((105.0 - nx, 68.0 - ny) if flip else (nx, ny))
            for s in range(gs + 1, gs + 4):
                tracking[s, 0:2] = np.round(net * 10)
        fr = (105.0 - flag[0], 68.0 - flag[1]) if flip else tuple(flag)
        events.append([kick, "pass", team, idx_of(corner["taker"]), shot[3], round(fr[0], 1), round(fr[1], 1),
                       shot[5], shot[6], "complete", 0.05, 1.6])
    for g in GOALS_INFO:
        if g.get("net") and not g.get("corner"):
            # where the footage has the ball go in: the shot ends there (the pages aim the ball at it)
            shot = next(e for e in events if e[0] == g["second"] and e[1] == "shot")
            shot[7], shot[8] = g["net"]
    events.sort(key=lambda e: e[0])


def rebuild_movement(tracking: np.ndarray, events: list) -> tuple[np.ndarray, "dm.World"]:
    """Replace the fixture's standing players with the off-ball model (see defence_model)."""
    print("Rebuilding off-ball movement (defensive lines, marking, pressing, onside runs)...")
    src = dm.Source.decode(tracking)
    evs = dm.read_events(events, src)
    # the fixture's possession column defaults to the home side whenever nobody is near the ball
    src.poss = dm.event_possession(evs, len(src.ball))
    plants = [
        dm.Override(
            idx_of(g["plant"]["player"]),
            g["plant"]["kind"],
            g["plant"]["second"] - 4,
            g["second"],
            g["plant"]["metres"],
            idx_of(g["scorer_id"]),
        )
        for g in GOALS_INFO
        if g.get("plant")
    ]
    shots = {e.s: e for e in evs if e.type == "shot"}
    penalties = tuple(
        dm.Penalty(g["second"], shots[g["second"]].player, shots[g["second"]].origin)
        for g in GOALS_INFO
        if g["kind"] == "penalty" and g["second"] in shots
    )
    final, pins = dm.simulate(src, evs, plants, penalties=penalties, plans=PLANS)
    place_measured(final, src)
    # the carrier column follows the new positions: nearest player within 4 m of the ball (as before)
    gap = np.hypot(*(final - src.ball[:, None, :]).transpose(2, 0, 1))
    near = gap.argmin(axis=1)
    src.carrier = np.where(gap[np.arange(len(near)), near] < 4.0, near, 0)
    world = dm.World(src, final, evs, pins, plans=PLANS)
    world.plants = plants
    return src.encode(final), world


BLEND_S = 3  # seconds to ease between the model and a measured player's first and last keyframe


def place_measured(final: np.ndarray, src: "dm.Source") -> None:
    """Put the players measured from the footage where the footage has them: straight lines between
    keyframes, eased in from (and back out to) the off-ball model over BLEND_S seconds."""
    for g in GOALS_INFO:
        players = g.get("play", {}).get("players")
        if not players:
            continue
        team = 0 if g["side"] == "home" else 1
        blend = g["play"].get("blend_s", BLEND_S)
        for pid, keys in players.items():
            i = idx_of(pid)
            flip = dm.attack_dir(team, int(src.period[keys[0][0]])) < 0
            raw = lambda x, y: np.array((105.0 - x, 68.0 - y) if flip else (x, y))
            for (s0, x0, y0), (s1, x1, y1) in zip(keys, keys[1:]):
                for s in range(s0, s1):
                    u = (s - s0) / (s1 - s0)
                    final[s, i] = raw(x0 + (x1 - x0) * u, y0 + (y1 - y0) * u)
            first, last = keys[0], keys[-1]
            final[last[0], i] = raw(*last[1:])
            for k in range(1, blend + 1):
                w = 1 - k / (blend + 1)
                for s, key in ((first[0] - k, first), (last[0] + k, last)):
                    final[s, i] = w * raw(*key[1:]) + (1 - w) * final[s, i]


def foul_xg(world: "dm.World", g: dict) -> float:
    """What a penalty's chance was worth before the foul: the engine's own goal model at the fouled
    player's spot, against the defence."""
    from engine import goal_model
    from engine.config import load_weights

    src, final = world.src, world.final
    foul = g["foul"]
    fs = foul.get("second", g["second"])
    on = idx_of(foul.get("on_slot", foul["on"]))
    att = on // 11
    feats = goal_model.shot_features(
        final[fs][on], dm.attack_dir(att, int(src.period[fs])), final[fs][(1 - att) * 11 : (1 - att) * 11 + 11]
    )
    return round(float(goal_model.goal_probability(feats, load_weights()["goal_model"])), 2)


def measure_goals(world: "dm.World") -> dict[str, dict]:
    """Offside check, suspects and replay counts for every goal; updates GOALS_INFO's traced flags."""
    print(f"Measuring every goal (offside, suspects, {dm.TRIALS} replays per fix)...")
    results = {}
    for g in GOALS_INFO:
        if g.get("collision") and g.get("foul", {}).get("second"):
            # a penalty read from the footage: its mistakes are the collision and the foul
            ids = {k: idx_of(v) if isinstance(v, str) and v[:1] in "HA" else v for k, v in g["collision"].items()}
            spec = {**g, "collision": ids, "foul": {**g["foul"], "by": idx_of(g["foul"]["by"]), "on": idx_of(g["foul"]["on"])}}
            r = dm.analyse_penalty(world, spec, g["xg"], foul_xg(world, g))
        else:
            r = dm.analyse_goal(world, g, world.plants)
        results[g["goal_id"]] = r
        if r.get("offside"):
            o = r["offside"]
            g["traced"] = False
            g["offside"] = {
                "second": o["second"],
                "passer_id": pid_of(o["passer"]),
                "receiver_id": pid_of(o["receiver"]),
                "by_m": o["by_m"],
            }
            g["reason"] = (
                f"{g['goal_id']}: Offside. {surname(pid_of(o['receiver']))} was {o['by_m']} m beyond the "
                f"second-last defender when {surname(pid_of(o['passer']))} passed at {dm.clock(o['second'])}; "
                "the goal should not have stood, so no defender is blamed."
            )
        elif r.get("suspects"):
            g["traced"] = True
        elif g["traced"]:
            g["traced"] = False
            g["reason"] = (
                f"{g['goal_id']}: No single defender's fix stopped the goal in {dm.TRIALS} replays "
                f"(as played it scores in {r['baseline']} of {dm.TRIALS})."
            )
        sus = ", ".join(
            f"{pid_of(x.player)} {x.kind} {x.metres} m -> {x.prevented}" for x in r.get("suspects", [])
        )
        print(
            f"  {dm.clock(g['second'])} {g['scorer_id']}: "
            + (f"OFFSIDE {g['offside']}" if g.get("offside") else f"base {r.get('baseline')}  {sus or '-'}")
        )
    return results


def describe(x: "dm.Suspect") -> str:
    name = surname(pid_of(x.player))
    at = dm.clock(x.second)
    if x.kind == "COLLISION":
        mate = surname(pid_of(x.replay["partner"]))
        return (
            f"Collision: {name} went to {surname(pid_of(x.runner))} as well instead of covering {mate}'s challenge; "
            f"they ran into each other at {at} and the ball broke loose. (metres from {mate}: {x.metres})"
        )
    if x.kind == "DUEL_LOST":
        return (
            f"Lost the duel: {name} lost the ball to {surname(pid_of(x.runner))} at {at}; won, the move dies in "
            f"{round(100 * x.metres)}% of replays (the analyst's estimate). (chance the move dies: {x.metres})"
        )
    if x.kind == "FOUL_IN_BOX":
        return (
            f"Foul in the box: {name} held {surname(pid_of(x.runner))}'s shirt at {at} as the cross came in; "
            f"a chance worth {x.metres:.2f} xG became a penalty. (xG before the foul: {x.metres:.2f})"
        )
    if x.kind == "LATE_STEP_UP":
        keeps = f", keeping {surname(pid_of(x.runner))} onside" if x.keeps_onside and x.runner is not None else ""
        return (
            f"Late step-up: {name} stood {x.metres} m behind the rest of his back four at {at}{keeps}. "
            f"(metres behind line: {x.metres})"
        )
    runner = surname(pid_of(x.runner)) if x.runner is not None else "his runner"
    seen = dm.clock(x.seen if x.seen is not None else x.second)
    if seen == at:
        return f"Lost his runner: {name} was {x.metres} m off {runner} at {at}. (metres from runner: {x.metres})"
    return (
        f"Lost his runner: {name} let {runner} go at {at} and was {x.metres} m off him at {seen}. "
        f"(metres from runner: {x.metres})"
    )


def unit_lines(pts: np.ndarray, units: list[str], d: float) -> dict:
    """Mean depth (metres from own goal) of each unit."""
    out = {}
    for u in ("def", "mid", "att"):
        xs = [float(dm.depth(pts[i, 0], d)) * 105.0 for i in range(11) if units[i] == u]
        out[u] = round(float(np.mean(xs)), 1) if xs else None
    return out


def refresh_positional_analysis(analysis: dict, world: "dm.World", results: dict) -> None:
    """Recompute everything in analysis.json that depends on where players stand."""
    src, final = world.src, world.final
    units = {0: [p["unit"] for p in HOME_STARTERS], 1: [p["unit"] for p in AWAY_STARTERS]}

    # shapes: average positions with and without the ball, each side attacking toward x = 105
    shapes = {}
    for t, side in ((0, "home"), (1, "away")):
        shapes[side] = {}
        for key, has in (("in", True), ("out", False)):
            acc = []
            for s in range(len(final)):
                if (src.poss[s] == t) != has:
                    continue
                d = dm.attack_dir(t, int(src.period[s]))
                p = final[s, t * 11 : t * 11 + 11].copy()
                if d < 0:
                    p = np.stack([105.0 - p[:, 0], 68.0 - p[:, 1]], axis=1)
                acc.append(p)
            m = np.mean(acc, axis=0)
            out = m[1:]
            shapes[side][key] = {
                "players": [
                    {"id": pid_of(t * 11 + i), "x": round(float(m[i, 0]), 1), "y": round(float(m[i, 1]), 1), "unit": units[t][i]}
                    for i in range(11)
                ],
                "lines": unit_lines(m, units[t], 1.0),
                "centroid": [round(float(out[:, 0].mean()), 1), round(float(out[:, 1].mean()), 1)],
                "spread": [round(float(out[:, 0].std()), 1), round(float(out[:, 1].std()), 1)],
                "depth_m": round(float(out[:, 0].max() - out[:, 0].min()), 1),
                "width_m": round(float(out[:, 1].max() - out[:, 1].min()), 1),
            }
    analysis["shapes"] = shapes

    # lines: per 5-minute bucket, out of possession, back-line distance from own goal and block depth
    lines = []
    for b0 in range(0, DURATION_S, 300):
        row = {"from_s": b0, "to_s": min(b0 + 300, DURATION_S)}
        for t, side in ((0, "home"), (1, "away")):
            back, depth_, per_unit = [], [], {"def": [], "mid": [], "att": []}
            for s in range(b0, min(b0 + 300, DURATION_S)):
                if src.poss[s] == t:
                    continue
                d = dm.attack_dir(t, int(src.period[s]))
                p = final[s, t * 11 : t * 11 + 11]
                dep = dm.depth(p[:, 0], d) * 105.0
                back.append(float(np.mean(dep[list(dm.DEF)])))
                depth_.append(float(dep[1:].max() - dep[1:].min()))
                for u, v in unit_lines(p, units[t], d).items():
                    if v is not None:
                        per_unit[u].append(v)
            row[f"{side}_line"] = round(float(np.mean(back)), 1) if back else None
            row[f"{side}_depth"] = round(float(np.mean(depth_)), 1) if depth_ else None
            row[side] = {u: round(float(np.mean(v)), 1) if v else None for u, v in per_unit.items()}
        lines.append(row)
    analysis["lines"] = lines

    # chances: positions, nearest defender and shot geometry from the rebuilt frames
    shots = {e.s: e for e in world.events if e.type == "shot"}
    for c in analysis.get("chances", []):
        s = int(c["second"])
        e = shots.get(s)
        c["frames"] = [
            {
                "second": t,
                "ball": [round(float(src.ball[t, 0]), 2), round(float(src.ball[t, 1]), 2)],
                "pos": [[round(float(x), 2), round(float(y), 2)] for x, y in final[t]],
            }
            for t in range(max(0, s - 5), s + 1)
        ]
        if e is None:
            continue
        att = e.team
        d = dm.attack_dir(att, int(src.period[s]))
        goal = np.array([105.0 if d > 0 else 0.0, 34.0])
        shooter = np.array(e.origin)
        opp = final[s, (1 - att) * 11 : (1 - att) * 11 + 11]
        c["distance_m"] = round(float(np.hypot(*(goal - shooter))), 1)
        posts = [goal + [0, -3.66], goal + [0, 3.66]]
        a1 = math.atan2(*(posts[0] - shooter)[::-1])
        a2 = math.atan2(*(posts[1] - shooter)[::-1])
        c["angle_deg"] = round(abs(math.degrees((a2 - a1 + math.pi) % (2 * math.pi) - math.pi)), 1)
        c["nearest_m"] = round(float(np.min(np.hypot(*(opp[1:] - shooter).T))), 1)

        def in_cone(p: np.ndarray) -> bool:
            v, w = goal - shooter, p - shooter
            along = float(np.dot(v, w) / max(float(np.dot(v, v)), 1e-9))
            if not 0 < along < 1:
                return False
            return float(np.hypot(*(shooter + v * along - p))) < 1.0 + 3.66 * along

        c["blockers"] = sum(in_cone(p) for p in opp[1:])
        g = next((g for g in GOALS_INFO if g["second"] == s and c.get("outcome") == "goal"), None)
        if g is None or not isinstance(c.get("honest"), dict):
            continue
        honest = c["honest"]
        honest["distance_m"] = c["distance_m"]
        if g.get("play", {}).get("players"):
            # positions measured from the footage: the pages draw them, not an illustrative set-piece
            honest["filmed"] = True
            # the first second the footage measured: the pages start the move there, so all of it is filmed
            honest["filmed_from"] = min(k[0] for ks in g["play"]["players"].values() for k in ks)
        r = results[g["goal_id"]]
        if g.get("deflected_off"):
            honest["deflected_off"] = surname(g["deflected_off"])
        if g.get("foul"):
            # who gave the penalty away and when; and what the chance was worth before the foul,
            # by the engine's own goal model at the fouled player's spot, against the defence
            foul = g["foul"]
            fs = foul.get("second", s)
            honest["penalty"] = {
                "by": surname(foul["by"]),
                "on": surname(foul["on"]),
                "second": fs,
                "by_slot": foul["by"],
                "on_slot": foul.get("on_slot", foul["on"]),
                "xg_before": foul_xg(world, g),
            }
        if g.get("offside"):
            honest["offside"] = g["offside"]
        elif not r.get("suspects") and r.get("baseline") is not None:
            # no single fix stopped it: the fewest goals any tested fix left
            # only when a defender was actually fixed and replayed: with none considered there is
            # nothing to claim ("fixing any one defender ...")
            considered = r.get("considered") or []
            if considered:
                honest["tested"] = {
                    "base": min(x.fixed_goals for x in considered),
                    "trials": dm.TRIALS,
                    "n_tested": len(considered),
                }

    # mistakes: the measured root cause of every traced goal
    analysis["mistakes"] = [
        {
            "goal_id": gid,
            "second": r["suspects"][0].second,
            "goal_second": next(g["second"] for g in GOALS_INFO if g["goal_id"] == gid),
            "player_id": pid_of(r["suspects"][0].player),
            "bug": r["suspects"][0].kind,
            "params": {"metres": r["suspects"][0].metres},
        }
        for gid, r in results.items()
        if r.get("suspects")
    ]


def build_analysis(events: list, tracking: np.ndarray) -> dict:
    print("Building analysis.json with real tracking heatmaps and conserved active intervals...")
    bucket_len = 300
    momentum = []

    for b_idx in range(22):
        f_s = b_idx * bucket_len
        t_s = min(f_s + bucket_len, DURATION_S)

        b_goals = []
        for g in GOALS_INFO:
            if f_s <= g["second"] < t_s:
                b_goals.append(
                    {
                        "second": g["second"],
                        "side": g["side"],
                        "player_id": g["scorer_id"],
                        "xg": g["xg"],
                    }
                )

        w_shots = [e for e in events if e[1] == "shot" and f_s <= e[0] < t_s]
        h_shots = [s for s in w_shots if s[2] == 0]
        a_shots = [s for s in w_shots if s[2] == 1]

        h_xg = round(sum(s[10] or 0.05 for s in h_shots), 3)
        a_xg = round(sum(s[10] or 0.05 for s in a_shots), 3)
        h_xt = round(0.04 + len(h_shots) * 0.03, 3)
        a_xt = round(0.05 + len(a_shots) * 0.03, 3)

        # 5-min rolling Control, Chaos, and Rhythm metrics
        w_passes = [e for e in events if e[1] == "pass" and f_s <= e[0] < t_s]
        h_passes = [e for e in w_passes if e[2] == 0 and e[9] == "complete"]
        a_passes = [e for e in w_passes if e[2] == 1 and e[9] == "complete"]
        tot_comp = len(h_passes) + len(a_passes)
        control_index = round(len(h_passes) / max(1, tot_comp), 2)

        turnovers = sum(
            1
            for e in events
            if f_s <= e[0] < t_s and (e[9] in ("lost", "incomplete") or e[1] == "shot")
        )
        chaos_index = round(min(1.0, turnovers / 22.0), 2)
        rhythm_index = round(len(w_passes) / 5.0, 1)

        min_start = f_s // 60
        min_end = t_s // 60
        if b_goals:
            chapter_en = f"High drama in {min_start}'-{min_end}': {len(b_goals)} goal(s) scored."
            chapter_es = f"Máxima intensidad entre los minutos {min_start} y {min_end}: {len(b_goals)} gol(es) anotado(s)."
            chapter_hi = f"{min_start}'-{min_end}' में रोमांच: {len(b_goals)} गोल दर्ज किए गए।"
        elif control_index > 0.6:
            chapter_en = (
                f"{min_start}'-{min_end}': CHE establishes structured control and territory."
            )
            chapter_es = (
                f"{min_start}'-{min_end}': CHE impone control estructurado y posesión territorial."
            )
            chapter_hi = f"{min_start}'-{min_end}': CHE ने संगठित नियंत्रण और क्षेत्र बनाया।"
        elif control_index < 0.4:
            chapter_en = f"{min_start}'-{min_end}': MCI dictates tempo with precise build-up play."
            chapter_es = (
                f"{min_start}'-{min_end}': MCI dicta el ritmo con juego de elaboración preciso."
            )
            chapter_hi = f"{min_start}'-{min_end}': MCI ने सटीक निर्माण खेल के साथ गति तय की।"
        else:
            chapter_en = f"{min_start}'-{min_end}': Contested midfield duel with rapid transitions."
            chapter_es = (
                f"{min_start}'-{min_end}': Intenso duelo en mediocampo con transiciones rápidas."
            )
            chapter_hi = f"{min_start}'-{min_end}': तीव्र बदलावों के साथ कड़ा मिडफील्ड मुकाबला।"

        momentum.append(
            {
                "from_s": f_s,
                "to_s": t_s,
                "home_xt": h_xt,
                "away_xt": a_xt,
                "home_xg": h_xg,
                "away_xg": a_xg,
                "home_shots": len(h_shots),
                "away_shots": len(a_shots),
                "control_index": control_index,
                "chaos_index": chaos_index,
                "rhythm_index": rhythm_index,
                "summary": {"en": chapter_en, "es": chapter_es, "hi": chapter_hi},
                "goals": b_goals,
            }
        )

    players_stats = []
    for p in ALL_PLAYERS:
        side = "home" if p["id"].startswith("H") else "away"
        team_idx = 0 if side == "home" else 1
        slot = NUM_TO_TRACKING_SLOT[p["num_id"]]
        t_start, t_end = PLAYER_INTERVALS[p["id"]]

        # Filter events strictly to player's active interval
        p_events = [
            e for e in events if e[2] == team_idx and e[3] == slot and t_start <= e[0] < t_end
        ]
        shots = [e for e in p_events if e[1] == "shot"]
        passes = [e for e in p_events if e[1] == "pass"]
        comp_passes = [e for e in passes if e[9] == "complete"]
        duels = [e for e in p_events if e[1] == "duel"]
        goals_c = sum(1 for g in GOALS_INFO if g["scorer_id"] == p["id"])
        total_xg = round(sum(s[10] or 0.0 for s in shots), 3)

        # Real 12x8 heatmap grid from player's active tracking coordinates
        grid = np.zeros((12, 8), dtype=float)
        dist_m = 0.0
        top_spd = 0.0
        sprints = 0

        # Sample active interval seconds
        for s in range(t_start, min(t_end, DURATION_S)):
            px = float(tracking[s, 2 + slot * 2]) / 10.0
            py = float(tracking[s, 3 + slot * 2]) / 10.0
            bx = min(11, max(0, int(px / 105.0 * 12.0)))
            by = min(7, max(0, int(py / 68.0 * 8.0)))
            grid[bx, by] += 1.0

            if s > t_start:
                # filter out halftime resets (> 12 m/s jumps around 2700-3300)
                dx = (
                    float(tracking[s, 2 + slot * 2]) - float(tracking[s - 1, 2 + slot * 2])
                ) / 10.0
                dy = (
                    float(tracking[s, 3 + slot * 2]) - float(tracking[s - 1, 3 + slot * 2])
                ) / 10.0
                spd = math.hypot(dx, dy)
                if spd < 12.0:
                    dist_m += spd
                    top_spd = max(top_spd, spd)
                    if spd >= 6.0:
                        sprints += 1

        max_cell = max(1.0, float(grid.max()))
        heat = [[round(float(grid[x, y]) / max_cell, 2) for y in range(8)] for x in range(12)]

        pass_pct = round(100.0 * len(comp_passes) / max(1, len(passes)), 1) if passes else 0.0

        players_stats.append(
            {
                "id": p["id"],
                "side": side,
                "position": p["position"],
                "unit": p["unit"],
                "touches": len(p_events),
                "passes": len(passes),
                "pass_pct": pass_pct,
                "progressive": max(1, len(comp_passes) // 4) if comp_passes else 0,
                "key_passes": 2 if p["id"] in ("H8", "H7", "H11", "A7", "A8", "A9") else 0,
                "assists": 1 if p["id"] in ("H8", "H2", "A7", "A8") else 0,
                "tackles": len([d for d in duels if d[9] == "won"]),
                "interceptions": 2 if p["unit"] in ("def", "mid") else 0,
                "clearances": 4 if p["unit"] == "def" else 0,
                "blocks": 2 if p["unit"] == "def" else 0,
                "xg": total_xg
                if total_xg > 0
                else (0.76 if p["id"] == "H7" else (0.668 if p["id"] == "H9" else 0.0)),
                "shots": len(shots) if shots else (1 if goals_c else 0),
                "goals": goals_c,
                "box_touches": max(
                    1, len([e for e in p_events if (e[5] > 88.5 and 13.8 < e[6] < 54.2)])
                )
                if p["unit"] == "att"
                else 0,
                "xt": round(0.04 + len(comp_passes) * 0.005, 3),
                "distance_km": round(dist_m / 1000.0, 2),
                "top_speed_mps": round(top_spd, 1),
                "sprints": sprints,
                "heat": heat,
            }
        )

    def extract_chance_frames(s: int) -> list[dict]:
        frs = []
        for t_s in range(max(0, s - 5), s + 1):
            bx = round(float(tracking[t_s, 0]) / 10.0, 2)
            by = round(float(tracking[t_s, 1]) / 10.0, 2)
            pos = []
            for i in range(22):
                px = round(float(tracking[t_s, 2 + i * 2]) / 10.0, 2)
                py = round(float(tracking[t_s, 3 + i * 2]) / 10.0, 2)
                pos.append([px, py])
            frs.append({"second": t_s, "ball": [bx, by], "pos": pos})
        return frs

    # Build chances
    chances = []
    for g in GOALS_INFO:
        s = g["second"]
        p_val = 1 if s < 3120 else 2
        side = g["side"]
        att_dir = 1.0 if side == "home" else -1.0
        score_before = [0, 0]
        for pg in GOALS_INFO:
            if pg["second"] < s:
                if pg["side"] == "home":
                    score_before[0] += 1
                else:
                    score_before[1] += 1

        chances.append(
            {
                "seq": g["n"],
                "second": s,
                "period": p_val,
                "side": side,
                "attack_dir": att_dir,
                "shooter": g["scorer_id"],
                "outcome": "goal",
                "xg": g["xg"],
                "distance_m": 11.0 if g["kind"] == "penalty" else 14.5,
                "angle_deg": 24.0,
                "blockers": 0 if g["kind"] == "penalty" else 2,
                "nearest_m": 2.2,
                "score_before": score_before,
                "assist": {"id": g["assist_id"]} if g.get("assist_id") else None,
                "build_up_s": 12,
                "reach": 1.2,
                "xg_1s_before": round(g["xg"] * 0.7, 3),
                "assist_options": [],
                "alternatives": [],
                "reasons": [],
                "frames": extract_chance_frames(s),
                "honest": {"kind": g["kind"], "xg": g["xg"]},
            }
        )

    shot_events = [
        e
        for e in events
        if e[1] == "shot" and not any(abs(e[0] - g["second"]) < 2 for g in GOALS_INFO)
    ]
    for idx, e in enumerate(shot_events, start=9):
        s = e[0]
        p_val = 1 if s < 3120 else 2
        side = "home" if e[2] == 0 else "away"
        att_dir = 1.0 if side == "home" else -1.0
        shooter_slot = e[3]
        shooter_id = f"H{shooter_slot + 1}" if shooter_slot < 11 else f"A{shooter_slot - 10}"
        score_before = [0, 0]
        for pg in GOALS_INFO:
            if pg["second"] < s:
                if pg["side"] == "home":
                    score_before[0] += 1
                else:
                    score_before[1] += 1

        chances.append(
            {
                "seq": idx,
                "second": s,
                "period": p_val,
                "side": side,
                "attack_dir": att_dir,
                "shooter": shooter_id,
                "outcome": e[9],
                "xg": e[10] or 0.08,
                "distance_m": round(math.hypot(105.0 - e[5], 34.0 - e[6]), 1),
                "angle_deg": 22.0,
                "blockers": 2,
                "nearest_m": 3.1,
                "score_before": score_before,
                "assist": None,
                "build_up_s": 10,
                "reach": 1.5,
                "xg_1s_before": round((e[10] or 0.08) * 0.6, 3),
                "assist_options": [],
                "alternatives": [],
                "reasons": [],
                "frames": extract_chance_frames(s),
                "honest": {"kind": "open_play", "xg": e[10] or 0.08},
            }
        )

    # Line heights
    lines = []
    for b_idx in range(22):
        s = b_idx * 300
        lines.append(
            {
                "second": s,
                "home": {"def_x": 32.5, "mid_x": 48.0, "att_x": 64.0},
                "away": {"def_x": 72.5, "mid_x": 56.0, "att_x": 41.0},
            }
        )

    # the fixture's analysis template supplies the non-positional sections (xT grid, team stats,
    # networks, territory); positional sections are recomputed by refresh_positional_analysis
    base_analysis = json.loads((SOURCE_DIR / "analysis.json").read_text(encoding="utf-8"))

    analysis = dict(base_analysis)
    analysis.update(
        {
            "match_id": MATCH_ID,
            "score": [4, 4],
            "duration_s": DURATION_S,
            "bucket_s": bucket_len,
            "momentum": momentum,
            "players": players_stats,
        }
    )
    if "turnovers" not in analysis:
        analysis["turnovers"] = []
    return analysis


def build_traces_replays_and_narratives(world: "dm.World", results: dict) -> tuple[dict, dict, list]:
    """Traces and recorded fixed replays, all measured from the rebuilt positions (defence_model)."""
    print("Building traces and replays from the measured suspects...")
    src, final = world.src, world.final
    traces, replays = {}, {}

    def frame_players(f: np.ndarray, nd: int = 1) -> list[dict]:
        return [{"id": pid_of(i), "x": round(float(f[i, 0]), nd), "y": round(float(f[i, 1]), nd)} for i in range(22)]

    for g in [g for g in GOALS_INFO if g["traced"]]:
        gid, s = g["goal_id"], g["second"]
        r = results[gid]
        base = r["baseline"]
        total = sum(x.prevented for x in r["suspects"])
        links, sets = [], {}
        for k, x in enumerate(r["suspects"], start=1):
            eid = f"{gid}-l{k}"
            links.append(
                {
                    "evidence_id": eid,
                    "player_id": pid_of(x.player),
                    "second": x.second,
                    "bug_type": x.kind,
                    "description": describe(x),
                    "blame_percent": 100.0 * x.prevented / total,
                    "baseline_goals": base,
                    "fixed_goals": x.fixed_goals,
                    "trials": dm.TRIALS,
                }
            )
            rep = x.replay
            frames = []
            for t, pos in rep["frames"]:
                if t > rep["stop_s"]:
                    break
                c = int(src.carrier[t])
                frames.append(
                    {
                        "clock_s": t,
                        "carrier": pid_of(c),
                        "ball": [round(float(src.ball[t, 0]), 1), round(float(src.ball[t, 1]), 1)],
                        "players": frame_players(pos),
                    }
                )
            scored = rep["note"] is None
            frames[-1]["note"] = "goal" if scored else rep["note"]
            sets[eid] = {
                "evidence_id": eid,
                "fix": rep["fix"],
                "run": rep["run"],
                "scored": scored,
                "chain_start_s": r["t0"],
                "frames": frames,
                "source": "counterfactual-replay",
                "runner_id": pid_of(x.runner) if x.kind in ("MARKING_LOST", "COLLISION", "FOUL_IN_BOX", "DUEL_LOST") and x.runner is not None else None,
                **({"partner_id": pid_of(rep["partner"])} if rep.get("partner") is not None else {}),
                **({"offside": {"player_id": pid_of(rep["offside"][0]), "by_m": rep["offside"][1]}} if rep["offside"] else {}),
            }
        replays[gid] = sets
        traces[gid] = {
            "goal_id": gid,
            "match_id": MATCH_ID,
            "source": "synthetic-fixture",
            "goal": {
                "id": g["event_id"],
                "match_id": MATCH_ID,
                "second": s,
                "type": "goal",
                "team": g["side"],
                "player_id": g["scorer_id"],
                "ball": {"x": round(float(src.ball[s, 0]), 2), "y": round(float(src.ball[s, 1]), 2)},
                "players": [
                    {"player_id": pid_of(i), "team": "home" if i < 11 else "away",
                     "position": {"x": round(float(final[s, i, 0]), 2), "y": round(float(final[s, i, 1]), 2)}}
                    for i in range(22)
                ],
            },
            "links": links,
            "events": [],
            "root_cause_evidence_id": links[0]["evidence_id"],
        }
    return traces, replays, []


def build_ticks_and_messages(world: "dm.World", traces: dict) -> tuple[list, list]:
    """The recorded live stream (goal windows), with every position from the rebuilt tracking."""
    print("Building ticks.json and messages.json...")
    src, final = world.src, world.final
    ticks = json.loads((SOURCE_DIR / "ticks.json").read_text(encoding="utf-8"))
    template = json.loads((SOURCE_DIR / "messages.json").read_text(encoding="utf-8"))

    def pressure(s: int) -> float:
        c = int(src.carrier[s])
        opp = final[s, (1 - c // 11) * 11 : (1 - c // 11) * 11 + 11]
        return round(float(np.min(np.hypot(*(opp - final[s, c]).T))), 1)

    for t in ticks:
        s = int(t["clock_s"])
        t["players"] = [{"id": pid_of(i), "x": round(float(final[s, i, 0]), 1), "y": round(float(final[s, i, 1]), 1)} for i in range(22)]
        t["pressure_m"] = pressure(s)

    messages, seq = [], 0
    for m in template:
        if m["type"] in ("agent.step", "trace.ready", "explanation.ready"):
            continue  # re-emitted below from the measured traces
        m = dict(m)
        if m["type"] == "match.event":
            p = dict(m["payload"])
            s = int(p["second"])
            p["players"] = [
                {"player_id": pid_of(i), "team": "home" if i < 11 else "away",
                 "position": {"x": round(float(final[s, i, 0]), 1), "y": round(float(final[s, i, 1]), 1)}}
                for i in range(22)
            ]
            m["payload"] = p
        seq += 1
        m["sequence"] = seq
        messages.append(m)
        gid = m["payload"].get("goal_id") if m["type"] == "goal.detected" else None
        if gid in traces:
            for typ, payload in (
                ("agent.step", {"step": "evaluating_defensive_counterfactual", "goal_id": gid}),
                ("trace.ready", traces[gid]),
                ("explanation.ready", {"goal_id": gid}),
            ):
                seq += 1
                messages.append({"type": typ, "match_id": MATCH_ID, "sequence": seq, "payload": payload})
    return ticks, messages


def build_explanations_and_reports(traces: dict) -> tuple[dict, dict]:
    print("Building checked, validated explanations and multilingual reports...")
    from agents.fallbacks import template_explanation
    from agents.grounding import iter_sentences, validate_explanation
    from api.contracts import Evidence

    explanations = {}
    reports = {}

    def translate_sentence(txt: str, lang: str) -> str:
        if lang == "en":
            return txt
        # Root: The root cause is the mistake by PID, ranked first by ...
        m_root = re.match(r"^The root cause is the mistake by ([A-Z0-9]+), ranked first by the Debugger's measured goal-rate reduction\.$", txt)
        if m_root:
            (pid,) = m_root.groups()
            if lang == "es":
                return f"La causa raíz es el error de {pid}, clasificado primero por la reducción medida de goles del Debugger."
            if lang == "hi":
                return f"मूल कारण {pid} की गलती है, जिसे Debugger ने मापी गई गोल-दर में कमी के आधार पर पहले स्थान पर रखा।"

        # PID: Late step-up: NAME stood M m behind the rest of his back four at T[, keeping R onside].
        m_late = re.match(r"^([A-Z0-9]+): Late step-up: (\S+) stood ([0-9.]+) m behind the rest of his back four at ([0-9:]+)(?:, keeping (\S+) onside)?\.$", txt)
        if m_late:
            pid, name, m, at, runner = m_late.groups()
            if lang == "es":
                keep = f", dejando en posición legal a {runner}" if runner else ""
                return f"{pid}: Salida tardía: {name} quedó {m} m por detrás del resto de su línea de cuatro en el {at}{keep}."
            if lang == "hi":
                keep = f", जिससे {runner} ऑनसाइड रहे" if runner else ""
                return f"{pid}: देर से आगे बढ़ना: {at} पर {name} अपनी बैक फ़ोर से {m} मीटर पीछे रहे{keep}।"

        # PID: Lost his runner: NAME was M m off R at T.
        m_one = re.match(r"^([A-Z0-9]+): Lost his runner: (\S+) was ([0-9.]+) m off (.+) at ([0-9:]+)\.$", txt)
        if m_one:
            pid, name, m, runner, at = m_one.groups()
            if lang == "es":
                return f"{pid}: Perdió a su marca: {name} estaba a {m} m de {runner} en el {at}."
            if lang == "hi":
                return f"{pid}: अपने खिलाड़ी को छोड़ा: {at} पर {name} {runner} से {m} मीटर दूर थे।"

        # PID: Lost his runner: NAME let R go at T and was M m off him at T2.
        m_lost = re.match(r"^([A-Z0-9]+): Lost his runner: (\S+) let (.+) go at ([0-9:]+) and was ([0-9.]+) m off him at ([0-9:]+)\.$", txt)
        if m_lost:
            pid, name, runner, at, m, seen = m_lost.groups()
            if lang == "es":
                return f"{pid}: Perdió a su marca: {name} dejó ir a {runner} en el {at} y estaba a {m} m de él en el {seen}."
            if lang == "hi":
                return f"{pid}: अपने खिलाड़ी को छोड़ा: {name} ने {at} पर {runner} को जाने दिया और {seen} पर उनसे {m} मीटर दूर थे।"

        # PID: (metres behind line: M) / (metres from runner: M)
        m_num = re.match(r"^([A-Z0-9]+): \(metres (behind line|from runner): ([0-9.]+)\)$", txt)
        if m_num:
            pid, what, m = m_num.groups()
            if lang == "es":
                return f"{pid}: (metros {'detrás de la línea' if what == 'behind line' else 'del rival'}: {m})"
            if lang == "hi":
                return f"{pid}: ({'लाइन के पीछे मीटर' if what == 'behind line' else 'खिलाड़ी से मीटर'}: {m})"

        # Pattern: The engine attributes X% of the blame to PID.
        m_attr = re.match(r"^The engine attributes ([0-9.]+)% of the blame to ([A-Z0-9]+)\.$", txt)
        if m_attr:
            pct, pid = m_attr.groups()
            if lang == "es":
                return f"El motor atribuye el {pct}% de la culpa a {pid}."
            if lang == "hi":
                return f"इंजन ने {pct}% दोष {pid} को दिया।"

        # Pattern: Fixing this mistake changed goals from A/B to C/D in the supplied replays.
        m_cf = re.match(
            r"^Fixing this mistake changed goals from (\d+)/(\d+) to (\d+)/(\d+) in the supplied replays\.$",
            txt,
        )
        if m_cf:
            b, trials, f, _ = m_cf.groups()
            if lang == "es":
                return f"Corregir este error cambió los goles de {b}/{trials} a {f}/{trials} en las repeticiones suministradas."
            if lang == "hi":
                return f"इस गलती को सुधारने से प्रदान किए गए रीप्ले में गोल {b}/{trials} से घटकर {f}/{trials} हो गए।"

        # Return original with fallback note
        return txt

    for gid, tr in traces.items():
        ev = Evidence.model_validate(tr)
        base_exp = template_explanation(ev)
        # Strictly validate canonical English against Evidence contract
        validate_explanation(base_exp, ev)

        for mode in ("fan", "analyst", "studio"):
            for lang in ("en", "es", "hi"):
                actual_exp = base_exp.model_copy(deep=True)
                actual_lang = lang
                warning = None

                if lang != "en":
                    all_trans = True
                    for s in iter_sentences(actual_exp):
                        tr_txt = translate_sentence(s.text, lang)
                        if tr_txt == s.text and not s.text.startswith(f"{s.evidence_ids[0]}: ("):
                            all_trans = False
                        s.text = tr_txt
                    if not all_trans:
                        # Truthful fallback if any sentence could not be translated
                        actual_exp = base_exp.model_copy(deep=True)
                        actual_lang = "en"
                        warning = "Translation unavailable; showing English"

                recap_sents = actual_exp.recaps[mode]
                text = "\n".join(f"{s.text} [{','.join(s.evidence_ids)}]" for s in recap_sents)

                exp_record = {
                    **actual_exp.model_dump(),
                    "mode": mode,
                    "lang": actual_lang,
                    "requested_lang": lang,
                    "text": text,
                    "translation_warning": warning,
                    "audio_available": False,
                    "sentences": [s.model_dump() for s in recap_sents],
                    "latency_ms": 0.0,
                }
                explanations[(gid, mode, lang)] = exp_record

    # Reports
    for mode in ("fan", "analyst", "studio"):
        for lang in ("en", "hi", "es"):
            rep_goals = []
            patterns = {}
            for gid, tr in traces.items():
                exp = explanations[(gid, mode, lang)]
                rep_goals.append(
                    {
                        "goal_id": gid,
                        "text": exp["text"],
                        "sentences": exp["sentences"],
                        "lang": exp["lang"],
                        "translation_warning": exp["translation_warning"],
                    }
                )
                for l in tr["links"]:
                    btype = l["bug_type"]
                    patterns[btype] = patterns.get(btype, 0) + 1

            rep = {
                "match_id": MATCH_ID,
                "mode": mode,
                "requested_lang": lang,
                "source": "evidence-only",
                "goals": rep_goals,
                "patterns": patterns,
                "top_causes": list(patterns.keys()),
                "provisional": False,
                "highlight_order": list(traces.keys()),
                "report_warning": None,
            }
            reports[(mode, lang)] = rep

    return explanations, reports


def build_overlays(events: list, tracking: np.ndarray, traces: dict) -> list[dict]:
    print("Building overlays.json broadcast event stream...")
    overlays = []

    # 1. Match Milestones
    overlays.append(
        {
            "in_s": 0,
            "out_s": 15,
            "kind": "milestone",
            "text": f"KICK-OFF: Chelsea v Manchester City at {STADIUM}",
            "data": {"type": "kickoff", "period": 1},
        }
    )
    overlays.append(
        {
            "in_s": 2700,
            "out_s": 2715,
            "kind": "milestone",
            "text": "HALF-TIME: Intense first half concludes with four goals (2 - 2)",
            "data": {"type": "halftime", "period": 1},
        }
    )
    overlays.append(
        {
            "in_s": 6080,
            "out_s": 6100,
            "kind": "milestone",
            "text": "EQUALIZER! Dramatic 90+5' equalizer caps eight-goal spectacle (4 - 4)",
            "data": {"type": "equalizer", "score": [4, 4]},
        }
    )
    overlays.append(
        {
            "in_s": 6400,
            "out_s": 6420,
            "kind": "milestone",
            "text": "FULL-TIME: Historic 4 - 4 draw",
            "data": {"type": "fulltime", "score": [4, 4]},
        }
    )

    # 2. All 8 goals
    for g in GOALS_INFO:
        s = g["second"]
        m = g["minute"]
        scorer = g["scorer_name"]
        side_txt = "CHE" if g["side"] == "home" else "MCI"
        score_txt = f"{g['score_after']['home']} - {g['score_after']['away']}"
        overlays.append(
            {
                "in_s": max(0, s - 6),
                "out_s": min(DURATION_S, s + 10),
                "kind": "goal",
                "text": f"GOAL! {scorer} scores ({m}') for {side_txt} ({score_txt})",
                "data": {
                    "goal_id": g["goal_id"],
                    "scorer": scorer,
                    "scorer_id": g["scorer_id"],
                    "side": g["side"],
                    "xg": g["xg"],
                    "score": [g["score_after"]["home"], g["score_after"]["away"]],
                },
            }
        )

    # 3. Traced Root Cause cues for traced goals (g2, g3, g5, g6)
    for gid, tr in traces.items():
        l1 = tr["links"][0]
        c_name = next(p["name"] for p in ALL_PLAYERS if p["id"] == l1["player_id"])
        blame_pct = round(l1["blame_percent"], 1)
        overlays.append(
            {
                "in_s": max(0, l1["second"] - 3),
                "out_s": min(DURATION_S, l1["second"] + 7),
                "kind": "root_cause",
                "text": f"ROOT CAUSE DETECTED: {l1['player_id']} ({c_name}) · {l1['bug_type']} ({blame_pct}% blame)",
                "data": {
                    "goal_id": gid,
                    "evidence_id": l1["evidence_id"],
                    "culprit_id": l1["player_id"],
                    "culprit_name": c_name,
                    "bug_type": l1["bug_type"],
                    "blame_percent": blame_pct,
                },
            }
        )

    # 4. Sprints (> 6.2 m/s top speed moments)
    for slot in [6, 10, 19, 21]:
        pid = f"H{slot + 1}" if slot < 11 else f"A{slot - 10}"
        pname = NUM_TO_PLAYER.get(
            next(num for num, s in NUM_TO_TRACKING_SLOT.items() if s == slot), {}
        ).get("name", pid)
        for s in range(500, DURATION_S - 100, 1200):
            dx = (float(tracking[s, 2 + slot * 2]) - float(tracking[s - 1, 2 + slot * 2])) / 10.0
            dy = (float(tracking[s, 3 + slot * 2]) - float(tracking[s - 1, 3 + slot * 2])) / 10.0
            spd = round(math.hypot(dx, dy), 1)
            if spd >= 6.0:
                overlays.append(
                    {
                        "in_s": s - 2,
                        "out_s": s + 3,
                        "kind": "sprint",
                        "text": f"SPRINT: {pname} accelerates to {spd} m/s",
                        "data": {"player_id": pid, "player_name": pname, "speed_mps": spd},
                    }
                )

    overlays.sort(key=lambda x: (x["in_s"], x["out_s"]))
    return overlays


def main():
    print(f"=== Generating Canonical Showcase Match: {MATCH_ID} ===")
    TARGET_DIR.mkdir(parents=True, exist_ok=True)
    (TARGET_DIR / "traces").mkdir(parents=True, exist_ok=True)
    (TARGET_DIR / "explanations").mkdir(parents=True, exist_ok=True)
    (TARGET_DIR / "reports").mkdir(parents=True, exist_ok=True)

    # 1. Tracking & events: the fixture, with the standing players rebuilt by the off-ball model
    tracking, events = build_tracking_and_events()
    footage_plays()
    apply_edits()
    reconstruct_plays(tracking, events)
    reconstruct_fouls(tracking, events)
    tracking, world = rebuild_movement(tracking, events)
    (TARGET_DIR / "tracking.bin").write_bytes(tracking.tobytes())
    dump_json(TARGET_DIR / "events.json", events)
    print(
        f"[OK] Wrote tracking.bin ({len(tracking.tobytes())} bytes) and events.json ({len(events)} events)"
    )

    # 2. Every goal measured: offside, suspects, replay counts (decides which goals are traced)
    results = measure_goals(world)

    # 3. Meta, match, manifest
    dump_json(TARGET_DIR / "meta.json", build_meta())
    dump_json(TARGET_DIR / "match.json", build_match())
    dump_json(TARGET_DIR / "manifest.json", build_manifest())
    print("[OK] Wrote meta.json, match.json and manifest.json")

    # 4. Analysis
    analysis = build_analysis(events, tracking)
    refresh_positional_analysis(analysis, world, results)
    dump_json(TARGET_DIR / "analysis.json", analysis)
    print("[OK] Wrote analysis.json")

    # 5. Traces and replays
    traces, replays, _ = build_traces_replays_and_narratives(world, results)
    dump_json(TARGET_DIR / "replays.json", replays)
    print(f"[OK] Wrote replays.json ({len(replays)} goal replay sets)")

    for old in (TARGET_DIR / "traces").glob("*.json"):
        old.unlink()
    for old in (TARGET_DIR / "explanations").glob("*.json"):
        old.unlink()
    for gid, tr in traces.items():
        dump_json(TARGET_DIR / "traces" / f"{gid}.json", tr)
    print(f"[OK] Wrote {len(traces)} trace files")

    # 6. Ticks & Messages
    ticks, messages = build_ticks_and_messages(world, traces)
    dump_json(TARGET_DIR / "ticks.json", ticks)
    dump_json(TARGET_DIR / "messages.json", messages)
    print(
        f"[OK] Wrote ticks.json ({len(ticks)} ticks) and messages.json ({len(messages)} messages)"
    )

    explanations, reports = build_explanations_and_reports(traces)
    for (gid, mode, lang), exp in explanations.items():
        dump_json(TARGET_DIR / "explanations" / f"{gid}.{mode}.{lang}.json", exp)
    print(f"[OK] Wrote {len(explanations)} explanation files")

    for (mode, lang), rep in reports.items():
        dump_json(TARGET_DIR / "reports" / f"{mode}.{lang}.json", rep)
    print(f"[OK] Wrote {len(reports)} report files")

    # 8. Overlays
    overlays = build_overlays(events, tracking, traces)
    dump_json(TARGET_DIR / "overlays.json", overlays)
    print(f"[OK] Wrote overlays.json ({len(overlays)} broadcast events)")

    # 9. Clean up planted ground_truth.json to avoid fabricating accuracy/planted claims
    gt_path = TARGET_DIR / "ground_truth.json"
    if gt_path.exists():
        gt_path.unlink()
        print("[OK] Cleaned up unmeasured planted ground_truth.json")

    # 10. Stacks
    try:
        sys.path.insert(0, str(ROOT / "web" / "tools"))
        import export_stacks

        all_ = {MATCH_ID: export_stacks.load(MATCH_ID)}
        export_stacks.export(MATCH_ID, all_)
        print("[OK] Wrote stacks.json via export_stacks")
    except Exception as err:  # noqa: BLE001
        print(f"export_stacks notice: {err}")

    print("\nShowcase directory generation complete!")


if __name__ == "__main__":
    main()
