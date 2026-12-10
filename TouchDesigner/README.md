# ARCANE — TouchDesigner build

Reference-accurate realtime hand-tracked installation, rebuilt in
**TouchDesigner + TDMCP**. The source of truth for interaction and timing is
the reference video analysis in [`../docs/reference_analysis.md`](../docs/reference_analysis.md);
the audit of why the old web build felt slow is in
[`../docs/latency_audit.md`](../docs/latency_audit.md).

```
TouchDesigner/
├── scripts/
│   ├── timing.py             reference-derived timing constants (§38)
│   ├── gesture_geometry.py   landmark geometry + PoseGate hysteresis (§4, §17)
│   ├── arcane_fsm.py         session FSM + concurrent visual layers (§20-21)
│   ├── synthetic_hands.py    21-landmark fixtures (shared by tests + TD)
│   ├── runtime_driver.py     rows → gesture → FSM → render flags (pure Python)
│   ├── landmark_link.py      UDP transport: tracker datagrams ↔ INPUT/hands rows
│   ├── camera_bridge.py      shared-memory camera frames TD → tracker
│   ├── tracker_launcher.py   starts/stops the headless tracker from inside TD
│   ├── hand_tracker.py       camera → MediaPipe → UDP (external process)
│   ├── frame_driver.py       SESSION/frame Execute DAT source (per-frame entry)
│   └── build_arcane.py       builds the TD network (§24)
├── tests/
│   ├── test_arcane.py        43 acceptance tests, plain CPython (§25, §37)
│   ├── test_runtime_driver.py 32 driver/wiring tests, plain CPython
│   ├── test_landmark_link.py  26 transport tests, plain CPython
│   ├── test_in_td.py         25 checks driven through the LIVE TD network
│   └── test_in_td_udp.py     27 checks over the REAL camera transport
├── models/hand_landmarker.task   MediaPipe hand model (7.8 MB, Apache-2.0)
├── START TRACKER.command     manual tracker fallback (normal launch is the .toe)
├── object_calibration.json   per-object scale/anchor/material/particles (§8)
└── vendor/                   TDMCP 1.1.58 (tox, json, plugin)
```

## How the camera path works

```
FaceTime HD camera
   → INPUT/webcam (TouchDesigner is the ONLY camera client)
   → INPUT/webcam_small (fitTOP 640×360)
   → camera_bridge shared ring  (TD publishes, tracker reads)
   → hand_tracker.py  (OpenCV + MediaPipe HandLandmarker, external process)
   → UDP 127.0.0.1:7100 (one datagram = one detector frame)
   → landmark_link.LandmarkLink  (inside TouchDesigner)
   → INPUT/hands rows  (role, pose, confidence, frame, 21 × x/y/z)
   → RuntimeDriver.feed → PoseGate → ArcaneSession → render flags
```

macOS gives a camera to one client at a time. If the tracker opens the
camera as well as the webcam TOP, one of them gets a black feed — that was
the "big black screen". TouchDesigner therefore owns the camera and publishes
640×360 RGB frames into a two-slot shared-memory ring; the tracker attaches
to that ring (`--shm`) instead of calling `cv2.VideoCapture`. Only the
landmark datagrams use UDP.

The tracker owns **only** the camera. Every gesture rule, threshold and
timing band stays in `runtime_driver.py`, so the thing on screen is the same
code the unit tests cover. The tracker supplies 21 raw landmarks per hand and
gets out of the way.

`SESSION/startup` launches this process when the project opens. It runs
headless (`--show` is deliberately absent), inherits TouchDesigner's camera
permission, and is stopped again on project exit or when it notices its
parent is gone. The pid file and log are `TouchDesigner/.tracker.pid` and
`TouchDesigner/tracker.log`.

Hand roles: **your left hand is the controller** (summon / move / exit); your
right hand is secondary (open = dissolve, fist = next object). Use
`--primary right` to swap.

The `frame` column of each row is the detector's frame counter. It is what
lets the PoseGate count **tracker** frames rather than render frames, so a
30 FPS detector confirms a pose in 67 ms even though TouchDesigner renders at
60 FPS.

Transport health is published every frame into `SESSION/snapshot`
(`link_active`, `link_packets`, `link_last_frame`, `link_malformed`,
`link_error`) — "the camera is not arriving" and "the session never
activated" look identical without it.

The socket registry lives on the `sys` module, not in `landmark_link`'s
module globals, because `frame_driver` drops that module from `sys.modules`
on every reload (so source edits take effect). A registry inside the module
would start empty while the old `LandmarkLink` still owned the port, and the
new one would fail with `EADDRINUSE` on every retry. If a bind still loses
that race, the rebuilt module **adopts** the existing instance instead of
opening a second socket; a port held by anything other than our own class
still fails loudly, and the regression is covered by
`test_shared_link_readopts_instance_after_module_reload`.

The `SESSION/frame` DAT text carries a hash of the driver plus every module it
reimports, so editing any of them re-executes the DAT rather than silently
running the previous import for the life of the session.

## Status

| Area | State |
|---|---|
| Reference frame analysis (6 timestamped sheets, pixel-verified) | **done** — `docs/reference_analysis.md` |
| Interaction logic + timing, ported and tested | **done** — 101/101 tests pass |
| TouchDesigner app installed | **done** — TD 2025.33230 + Non-Commercial key |
| TDMCP connected | **done** — TDMCP 1.1.58, `execute_code` bridge |
| Network built inside TD | **done** — 8 layers, 0 cook errors |
| Render chain wired (scene → two blur halos + diffused cloud pass → over lifted webcam → out) | **done** — pixel-verified |
| **Output window shows the composite** | **done** — `winop` bound; the old black rectangle was an unbound window |
| **Live webcam background** | **done** — `INPUT/webcam` reads 1280×720; consecutive frames differ |
| **Interaction loop running inside TD** | **done** — `SESSION/frame` drives the FSM every frame, 0 errors |
| **Full arc verified in TD, all four objects** | **done** — `assets/work/qa/v17/contact_sheet.png` |
| **Re-runnable in-TD test** | **done** — `tests/test_in_td.py`, 26/26, exit 0 |
| **Camera tracker built** (MediaPipe → UDP → TD) | **done** — model loads, detector runs |
| **Tracker starts with the project** | **done** — `SESSION/startup` launches it headless; no Terminal |
| **Camera access from the TD-launched tracker** | **done** — TD owns the camera; frames reach the tracker via shared memory |
| **Live webcam + landmarks together** | **done** — composite stays live (mean 0.14) while the tracker detects hands |
| **Full arc verified over the camera transport** | **done** — `tests/test_in_td_udp.py`, 27/27, exit 0 |
| **Dedicated output window** | **done** — borderless 1280×720 `OUTPUT/window`, opens on start |
| Human gesture cycle (real hand driving gestures) | **not tested** |
| Human visual sign-off vs reference | **not tested** (agent reviewed the v9 frames) |
| Hardware-GPU latency measurement | **not tested** |

## What the tests prove (101/101)

Run: `/opt/anaconda3/bin/python3 -m pytest TouchDesigner/tests/ -q`

This is **Tier 1**. Tier 2 (the same arc driven through the live TD network)
is [`tests/test_in_td.py`](tests/test_in_td.py), and Tier 2b (the same arc
over the real camera transport) is
[`tests/test_in_td_udp.py`](tests/test_in_td_udp.py) — see *How to test* below.

| Spec test | Assertion | Result |
|---|---|---|
| A | gesture recognition → cube begins appearing ≤ 120 ms | 3 frames = **100 ms** |
| B | gesture recognition → first object begins appearing ≤ 120 ms | same event, **100 ms** |
| C | open palm → dissolve starts ≤ 120 ms | 2 frames = **67 ms** |
| D | fist → next object forming ≤ 120 ms | 2 frames = **67 ms** |
| E | primary exit → cube begins disappearing ≤ 120 ms | 2 frames = **67 ms** |
| F | primary exit → camera-only 250–500 ms | **433 ms** |
| — | dissolve 200–450 ms | **300 ms** |
| — | materialize 250–500 ms | **350 ms** |
| — | full object change 500–900 ms (overlapped) | **530 ms perceived** |
| — | hysteresis band 67–133 ms | **2 frames = 67 ms** |
| — | no timer ever changes interaction state | 30 s + 60 s idle, events unchanged |
| — | cube never recreated/relocated across 3 switches | progress stays `1.0` |
| — | secondary fist never exits the session | 6 cycles, always `ACTIVE` |

These are **logic-level** results. They are not evidence of physical-webcam
latency, hardware-GPU performance, or human visual approval — those remain
untested until the app is installed and a real hand is in front of the camera.

## Architecture

```
WEBCAM ──► INPUT ──► GESTURE ──► SESSION ──► OBJECTS ─┐
            │          │            │          PARTICLES ├──► RENDER ──► OUTPUT
            │          │            │          SPATIAL ──┘    (alpha     (webcam
            │          │            │                          preserved)  + ARCANE)
            │          │            └── SESSION/frame (Execute DAT, Frame Start)
            │          │                 └── runtime_driver.RuntimeDriver
            │          │                       ├── PoseGate (2-frame, one-shot edges)
            │          │                       └── arcane_fsm.ArcaneSession
            │          └── classify / gates DATs (thresholds, documentation)
            ├── hands Table DAT (role, pose, 21 landmarks × 3)
            └── synth Table DAT (scripted poses — no camera needed)
```

**State machine** (`arcane_fsm.py`) — gesture events are the only triggers:

```
IDLE ──primary L──► ACTIVATING ──entry 200ms──► ACTIVE
                                              │        │
                              secondary open ─┤        ├─ primary exit ─► EXITING ─► IDLE
                                              ▼        │
                                          DISSOLVING ──┤ (300 ms, cloud idles)
                                              │        │
                          secondary fist ─────┤        │
                                              ▼        │
                                        MATERIALIZING ─┘ (350 ms, overlaps cloud)
```

`session.update(dt)` advances **interpolation only**. There is no branch in it
that ends, advances, or spawns a session — verified by
`test_update_never_changes_state_without_events` (60 s of updates, event log
frozen).

**Concurrent visual layers** (`VisualLayers`): cube progress, object phase,
cloud amount, and incoming object are independent channels, so outgoing
dissolve + persistent cloud + incoming form + hand tracking all run at once.
That overlap is what makes the perceived change 530 ms instead of a
1.07 s slideshow.

## Gestures

| Hand | Gesture | Command |
|---|---|---|
| Primary (viewer-left) | L pose: index + thumb out, three fingers curled | activate — cube + swan summoned **together** |
| Primary | continuous movement | object position / rotation / scale follows hand |
| Primary | deliberate curl/fist held 2 frames | **exit** — object + cube leave together, ~433 ms |
| Secondary (viewer-right) | open palm (4 fingers, 2-frame confirm) | dissolve current object |
| Secondary | closed fist | materialize **next** object (never exits) |

Sequence is deterministic: `swan → snoopy → flowers → dragon → swan`.

Hysteresis: `PoseGate` requires 2–4 consecutive frames (67–133 ms) before a
pose is confirmed, and fires **once per edge** — holding a pose cannot
re-trigger (`test_edge_fires_once_while_pose_held`).

## Object anchoring

The anchor is written only by the primary-hand tracking loop into
`SPATIAL/anchor`. `arcane_fsm` stores **no transform at all**, so no code path
can re-centre an object to the origin — asserted by
`test_anchor_is_never_recentred_by_the_fsm`. Per-model placement comes from
`object_calibration.json` (`baseScale`, `positionOffset`, `rotationOffsetDeg`,
`attachmentPoint`, bounding-box normalization), applied *after* the shared
anchor, which is what produces the "same volume transforming" illusion.

Particles are emitted from each object's own regions with its own colours
(`particleProfile`), capped at `maxSpreadMultiplier: 1.6` so the cloud stays
inside the cube volume instead of exploding across frame.

## Running it

1. **Install TouchDesigner 2025.33230** (arm64 DMG from Derivative) and
   activate a **Non-Commercial** key from your Derivative account — free, but
   the key is a credential only you can create. Output is capped at 1280×1280.
2. **Connect TDMCP**: drop [`vendor/TDMCP.tox`](vendor/TDMCP.tox) into the
   project, select it, `P` → MCP page → **Active** on, then click
   **Allow full control** on the panel that appears (a permission only you can
   grant). Requires TD ≥ 2025.33230 and Node.js ≥ 18.
3. **Register the server in OpenCode**:
   ```sh
   opencode mcp add tdmcp --url http://127.0.0.1:13316/mcp
   ```
4. **Ask the agent to build** — it will run
   `exec(open('TouchDesigner/scripts/build_arcane.py').read())` through TDMCP,
   which creates the eight named layers idempotently, then wire and tune them.
5. **Drive it without a camera first** — set `INPUT/synth` to
   `enabled = 1` and pick poses (`primary` / `secondary` ∈
   `none|point|open|fist`). `SESSION/frame` emits scripted 30 FPS landmark
   rows through the real `PoseGate` → FSM path, so you can watch the whole
   arc run before any tracker exists. Set `enabled = 0` to hand the loop to
   the camera tracker.
6. **Open `ARCANE.toe`.** That is the whole launch: `SESSION/startup` opens
   the borderless `OUTPUT/window` and starts the tracker headless, using
   TouchDesigner's camera permission. No Terminal, and no tracking preview.
   **Your left hand** summons (L-shape), moves the object and exits (fist);
   **your right hand** dissolves (open palm) and advances to the next object
   (fist).

   If you ever need the tracker by hand (debugging, or a different camera),
   the manual path still exists:
   ```sh
   cd /Users/ikhaisoshuare/Downloads/HOBBY
   ./TouchDesigner/START\ TRACKER.command
   ```
   Do **not** add `--show` for a performance: that opens a preview window
   with MediaPipe's green landmark dots. Those dots are the tracker's debug
   view, not ARCANE; the artwork is only in the ARCANE window.

Re-running the builder reuses existing operators — it never duplicates the
network.

## Honest limitations

- **Camera ownership is exclusive.** TouchDesigner owns the FaceTime camera
  and publishes frames to the tracker through a shared-memory ring; the
  tracker never opens the camera itself. That is what keeps the live webcam
  background and the landmarks working at the same time. A tracker started
  manually with `START TRACKER.command` opens the camera on its own and needs
  its own macOS permission — do not run it at the same time as the project.
- **No human gesture cycle has been observed.** Nothing has been driven by
  an actual L-shape, open palm or fist in front of the camera. Occlusion,
  hand swapping, and how MediaPipe's handedness label maps to "left = primary"
  are all **unverified** — if raising your left hand lights up the secondary
  role, rerun the tracker (or `START TRACKER.command`) with
  `--fix-handedness`.
- **No physical-webcam latency measurement.** The timing bands in the table
  above are logic-level; camera→pixel latency on this machine is unknown.
- **No performance numbers.** No FPS/cook-time/GPU measurement exists yet;
  the 0-error runs above were not timed. The machine was under extreme memory
  pressure during testing (load average 41–77, 9 GB of swap in use), which
  is its own finding: this build has never been profiled on an idle machine.
- **No human visual approval.** Nothing has been compared side-by-side with
  the reference by eye.
- **The particle cloud is sampled, not simulated.** Each object has a glTF
  point cloud sampled on its own triangles, with a multi-colour palette,
  emitted as that object dissolves. It is rendered in its own pass and
  diffused (blur 22, gain 1.5) so it reads as smoke rather than static. It is
  not a fluid/force simulation and does not react to velocity.
- **Visual tuning is subjective.** The current values are: cube bars
  emissive 0.55 / nodes 2.2 on a near-black base, key 2.4 / rim 1.2, glow
  0.03 near / 0.14 far, scrim 0.04 + 0.16 radial, cloud pass gain 1.5. The
  webcam lift is adaptive: it targets a 0.40 mean and clamps to 1.0–2.8, so a
  dark room is lifted and a bright room is left alone. These were chosen by
  looking at captures against the reference, not with a colour meter.
- **The cube is a thin 12-edge wireframe.** Its 8 corner dots are the bright
  part; the bars are deliberately dim. Rotated −12°/16° so it reads as a box
  rather than two overlapping squares.
- **The cloud colour washes toward white at high density.** Additive
  overlapping particles clip the core of a dense cloud, so the swan and
  Snoopy clouds read white. The flowers/dragon keep colour at the edges. An
  alpha-blended sprite pass would fix it; that is not implemented.
- The old web build remains in the repo as frozen evidence (47/47 unit tests,
  40/40 flow QA) and is untouched by this migration.

## Verified inside TouchDesigner (synthetic landmarks)

`SESSION/frame` is an Execute DAT on **Frame Start** — the single per-frame
entry point. Each frame it reads the landmark source, steps
`runtime_driver.RuntimeDriver`, applies the resulting render flags, and
publishes `SESSION/snapshot` + `SESSION/events`.

The latest full walk is 13 stages driven through the live network with real
frames ticking between calls, now **over the live webcam background** with a
person in frame (TD 2025.33230, 0 cook errors at every stage). The frames are
committed in [`assets/work/qa/v9/`](assets/work/qa/v9/) so the claim can be
checked without running anything:

| Stage | Pose | Snapshot | Visible result |
|---|---|---|---|
| idle | no hands | `idle / absent` | pure webcam, **0 px** rendered |
| summon | primary point | `active / solid` | cube + swan, swan shading and orange bill intact |
| dissolve | secondary open | `dissolving`, solid 0.44 / cloud 0.56 | swan breaking into its own points |
| cloud | secondary open | `dissolving / cloud` | swan-shaped point cloud, cube **still on** |
| materialize | secondary fist | `materializing / forming_next` | Snoopy forming over the last swan points |
| snoopy | neutral | `active / solid` | Snoopy with collar, cube on |
| dissolve_flowers | secondary open | `dissolving`, 0.39 / 0.61 | Snoopy cloud |
| materialize_flowers | secondary fist | `materializing / forming_next` | bouquet forming |
| flowers | neutral | `active / solid` | pink roses with petal detail, unlit material |
| dissolve_dragon | secondary open | `dissolving`, 0.39 / 0.61 | flower cloud |
| materialize_dragon | secondary fist | `materializing / forming_next` | dragon forming |
| dragon | neutral | `active / solid` | red dragon with scale shading |
| exit | primary fist | `exiting` → `idle` | object + cube fade, pure webcam |

The event log came back exactly
`summon → dissolve → materialize → exit`, the cube never dropped during the
object changes, only one object was solid at a time, and `cube.tx/ty` held
`[0.0216, -0.0648]` across the object-change arc — no re-centring, no
snap-back. The webcam frames were separately checked to differ between two
reads, so the background is live video rather than a cached still.

**Not proven by the above:** the Python tracker's camera permission, a real
hand performing the gestures, human sign-off against the reference, and
hardware-GPU latency. Those remain open.

## How to test — four tiers

### Tier 1 — logic, no TouchDesigner needed (101 tests, < 1 s)

```sh
/opt/anaconda3/bin/python3 -m pytest TouchDesigner/tests/ -q
```

Proves gesture geometry, hysteresis, timing bands, the FSM, the driver's
row→flag wiring, and the UDP transport (real sockets, real datagrams).
Fast and deterministic; run it after any script edit.

### Tier 2 — the live network inside TouchDesigner (25 checks, ~12 s)

Requires TouchDesigner open with `ARCANE.toe` loaded (TDMCP listening on
`127.0.0.1:13316`). Uses the synthetic landmark source, so **no camera and no
hand tracker are needed**.

```sh
/opt/anaconda3/bin/python3 TouchDesigner/tests/test_in_td.py
echo $?     # 0 = every check passed
```

Drives all six stages through the real `SESSION/frame` execute DAT with real
frames ticking between calls, then asserts on what came back:

| Stage | Asserts |
|---|---|
| 1 idle | `idle`, cube hidden, **0 px** |
| 2 summon | `active`, swan, cube visible, **exactly** swan drawn, pixels > 0, 0 cook errors |
| 3 dissolve | `dissolving`, cube **still** visible, 0 cook errors |
| 4 next object | `active`, snoopy, **exactly** snoopy drawn, pixels > 0, 0 cook errors |
| 5 exit | back to `idle`, cube hidden, no object drawn, **0 px** |
| 6 absent | stays `idle`, **0 px** |
| invariants | cube never relocated across the arc; event log is exactly `summon → dissolve → materialize → exit` |

It clears `SESSION/events` first (the log is append-only) and prints a
pass/fail table plus the exit code, so it is safe to re-run as often as you
like. **If TD is not running it tells you so and exits 2** instead of hanging.

### Tier 2b — the same arc over the real camera transport (27 checks, ~30 s)

Same six stages, but the landmarks arrive as **UDP datagrams** — the exact
path `hand_tracker.py` uses — from a background sender running at 30 FPS,
which is the cadence a detector actually runs at.

```sh
/opt/anaconda3/bin/python3 TouchDesigner/tests/test_in_td_udp.py
echo $?     # 0 = every check passed
```

This is the closest thing to the real thing that can run without a hand:
it proves the socket, the frame counter, the row schema, the source
selection and the whole gesture path together.

### Tier 3 — with a real hand

1. Open `ARCANE.toe` in TouchDesigner. The ARCANE output window opens and
   the tracker starts automatically; `INPUT/synth` is set to `enabled = 0`
   by the same startup callback.
2. Stand in front of the camera and watch the **ARCANE window** — not the
   TouchDesigner network editor. **Your left hand** summons (L-shape), moves
   the object, and exits (fist). **Your right hand** dissolves (open palm)
   and advances to the next object (fist).
3. If nothing activates, check the last lines of `TouchDesigner/tracker.log`.
   A tracker started by TD inherits TD's camera permission; a tracker started
   by hand from Terminal needs its own permission grant.

Green dots only appear if you run the manual tracker with `--show`. That
window is MediaPipe's landmark preview; ARCANE itself never draws them.

### Tier 4 — with your own eyes

Capture the render output and compare it frame-by-frame against the
reference sheets in `assets/work/reference_analysis/sheets/`.

**A passing test is not a finished experience** — the visual comparison
decides (spec §40). Tier 3–4 is where physical-webcam latency, occlusion
behaviour, and human visual approval get settled; none of them are claimed by
Tiers 1–2b.
