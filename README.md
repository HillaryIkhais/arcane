# ARCANE

A real-time, hand-tracked 3D augmented reality experience built with Three.js and MediaPipe. *The Living Field* is the art direction for this build: Swan, Snoopy, Flowers and Dragon inhabit a reactive cuboid above a full-screen webcam feed. The camera feed stays in the browser and the transparent WebGL layer never covers it.

## Current status

- **Working:** summon-based interaction — clean camera idle until the viewer-left L gesture summons the cuboid and first Swan together; the primary hand owns position/scale/orientation, the secondary hand owns open/fist transformation, and a sustained primary curl dissolves the object, fades the cuboid and returns to camera-only. The authoritative experience FSM is in `src/experienceFlow.js`; `TransitionController` remains the animation sub-FSM.
- **Verified in software:** 47/47 unit tests, 40/40 deterministic flow-QA checks, 36/36 hand-relative spatial acceptance checks, 9/9 transition-QA programmatic checks and 40/40 transition phase assertions. Evidence is in `assets/work/qa/flow/` and `assets/work/qa/transitions/`.
- **Not proven here:** physical live-hand webcam validation, 30 real gesture cycles, rapid open/close stress, human visual sign-off and hardware-GPU latency/performance. See “Limits of the evidence” below.
- **Preserved:** original models, textures, rig data, particle system, camera corrections, transparency fix, adaptive quality, cinematic rendering and application structure. No rebuild and no paid dependency.
- **Not implemented:** production depth segmentation and per-finger foreground occlusion.
- **Canonical implementation:** this browser app is the active build. The `TouchDesigner/` project is a separate, paused rebuild with its own renderer; it is not launched by default and does not pick up browser fixes (see `TouchDesigner/TESTING.md`). Do not test one expecting the other's behaviour.

## Requirements

- Node.js 20 or newer (Node 22 was used here).
- npm.
- A modern Chromium, Firefox or Safari browser with WebGL2.
- A webcam for live hand tracking.

Camera access works on `localhost`. A deployed build must be served over HTTPS because browsers restrict `getUserMedia()` on insecure origins.

## Start the app

From the repository root:

```bash
npm install
npm run dev
```

Open the URL printed by Vite. The default is:

```text
http://localhost:5173
```

If port 5173 is occupied, Vite picks the next free port.

To stop the dev server, press `Ctrl+C` in the terminal that is running `npm run dev`. Closing the browser tab does not stop it, and browser JavaScript cannot close a tab that it did not open — leave the app with the ARCANE exit action instead.

Camera permission is the only required entry action. Choose **Enter Experience**, allow the camera, then raise your viewer-left hand in the L shape. The environment activates by itself; there is no second required button. **Skip guide** is an optional compatibility control and calls the same no-op `calibrate()` path.

Production build and preview:

```bash
npm run build
npm run preview
```

A camera-free preview is available with `?demo=1`. It bypasses activation for visual QA:

```text
http://localhost:5173/?demo=1
http://localhost:5173/?demo=1&object=swan
http://localhost:5173/?demo=1&object=flowers
http://localhost:5173/?demo=1&object=dragon
```

Add `?quality=high|balanced|performance` to lock a rendering level. Add `?diagnostics=1` to expose diagnostics; they are hidden in normal production use.

## Interaction model

There are three distinct stages. The roles are determined by displayed screen position, not anatomical hand labels, and are memory-locked so a brief crossing cannot swap them.

| Stage | Hand | Gesture | Effect |
| --- | --- | --- | --- |
| 1. Activate | Primary / viewer-left | Index and thumb extended sideways; middle, ring and pinky curled | Cuboid draws in and the first Swan materializes. No button press. |
| 2. Place | Primary / viewer-left | Move the hand; spread or close the thumb–index span; bring the hand closer or further | The form hangs off the thumb-tip contact point. Span fine-scales it, apparent hand size depth-scales it, hand direction sets a restrained orientation, and the cuboid tracks the hand at a fixed hand-relative size. |
| 3. Transform | Primary / viewer-left | Pinch thumb + index together, then pull them apart | Contact vanishes the intact form instantly (cube unchanged, anchor/scale frozen); the first separation frame releases its cached-surface particles, which dissolve as you pull apart (progress driven by fingertip separation, 2D ratio 0.33→0.85). Latched — jitter cannot restart it. |
| 3b. Transform (alt) | Secondary / viewer-right | Open palm, then closed fist | Open palm still dissolves the active object (blocked while a pinch interaction is active); fist materializes the next one in the fixed sequence. |

### Activation specificity

`src/gestureMath.js` classifies the L pose from 21 normalized landmarks:

- the index finger must be extended;
- middle, ring and pinky must be curled;
- the thumb must be lateral in palm-relative units (`lateral >= 1.4`, `separation >= 0.9`), measured against the folded fingertips;
- pinch, open palm and plain point-with-tucked-thumb are excluded.

Two confirmed inference frames at about 30 FPS (`activationHoldMs: 70`) are required before `CAMERA_IDLE → ACTIVATION_DETECTED`.

### Spatial anchor and hand-relative sizing

Everything the forms and the interaction volume are sized, placed or oriented by is expressed against the live hand (`src/handSpatial.js`), never against fixed world constants:

- **Contact anchor:** the thumb tip (landmark 4) is the contact point. Each model declares an `anchorNorm` (its lower body, feet, bouquet base or tail) and a `contactOffset` in hand lengths, so the form hangs off the thumb instead of floating around its centroid — swan lower-body, Snoopy feet, flowers bouquet base, dragon lower body.
- **Size profiles:** the rendered form measures a fixed multiple of hand length — swan 1.2–1.4×, Snoopy 0.85–1.05×, flowers 1.15–1.4×, dragon wingspan 1.3–1.5× — re-calibrated once from the rendered pose so the profile means *rendered* size, not bind-pose size.
- **Span fine scale:** the 3D thumb–index span against palm width, compared to a neutral baseline captured at activation, deadband 0.10, gain 1.6, clamped 0.72–1.5 with a per-model multiplier. It is a continuous scale input only — never pinch selection.
- **Depth scale:** apparent hand size (wrist→middle-MCP distance vs the activation baseline) zooms the form 0.8–1.3×, so bringing the hand toward the lens grows it.
- **Combined envelope:** span and depth are complementary, but their product is clamped to **0.8–1.2×** of each model's calibrated base scale. This prevents two hand inputs from compounding into an oversized form; geometry is never stretched.
- **Orientation:** index aim plus palm tilt produce a clamped yaw/pitch/roll (±0.5 / ±0.35 / ±0.45 rad, mirrored) with velocity banking capped at 0.14 rad. There is no turntable spin anywhere; the models only carry a subtle idle float/sway.
- **Cuboid:** 2.2 × 1.9 × 1.3 hand lengths, centred `cuboidCenterOffset` up-right of the thumb so the hand reads at its lower-left edge — matching the reference composition — and stable to 0.0000 across object switching.
- **Dissolve cloud:** compact, dense-centred, colour-matched and parented under the selected form, so it stays in the interaction space and follows the hand; materialize preserves the anchor, cuboid and scale.

Filtering and light prediction run in normalized camera space before mapping to world space; `interactionPointToWorld()` projects without clamping and the cuboid follows with `cuboidLambda: 9`.

Two-hand scaling, secondary repositioning, primary switching, palm-centre-only anchoring, camera-centred placement, camera rotation and a lengthy vortex phase are disabled.

### Secondary transformation

The secondary hand only changes object state:

- one open-palm event dissolves the active object into particles;
- a fist seen during `DISSOLVING` queues exactly one materialization;
- one closed-fist event materializes the next object;
- holding a gesture does not repeat events (`gestureHoldMs: 67`, `gestureRearmMs: 90`, two-frame confirmation);
- the secondary hand never moves, scales or re-anchors the object.

The object order is **SWAN → SNOOPY → FLOWERS → DRAGON → SWAN**. Only one fully formed object is visible at a time.

### Experience FSM

`ExperienceFlow` rejects invalid transitions and exposes:

```text
CAMERA_IDLE → ACTIVATION_DETECTED → ENVIRONMENT_ENTERING
  → INITIAL_MATERIALIZATION → ACTIVE
  → DISSOLVING → PARTICLE_TRANSITION → MATERIALIZING → SETTLING → ACTIVE
```

`TRACKING_LOST` preserves the current visual state and last stable position, infers no gestures, and returns to the exact prior state when the primary hand reappears. Sustained absence (`idleTimeoutMs: 4200`) returns to `CAMERA_IDLE`. The brief-occlusion grace is `trackingGraceMs: 320`.

## Controls

| Input | Action |
| --- | --- |
| Camera permission | The only required entry action |
| Viewer-left L pose | Activates the environment and establishes the spatial anchor |
| Move viewer-left hand | Moves the object and cuboid |
| Spread/close thumb–index span | Fine-scales the form (continuous, clamped; not pinch selection) |
| Bring viewer-left hand closer/further | Depth-scales the form 0.8–1.3×; combined with span into a 0.8–1.2× envelope |
| Point/rotate the index finger | Restrained banking/tilt |
| Viewer-right open palm | Dissolves the active object (alternate trigger; suppressed during an active pinch interaction) |
| Viewer-right closed fist | Materializes the next object |
| Primary thumb–index pinch (fingertips meet, projected 2D ratio ≤ 0.24 palm widths; deep pinch 1 frame) | Vanishes the intact form immediately; anchor, scale and cube freeze |
| Primary pull apart (2D ratio ≥ 0.33) | Releases the cached-surface dissolve; progress follows separation to full at ~0.85 |
| `Controls` button or `H` | Opens/closes the hidden panel |
| `←` / `→` | Optional keyboard fallback for object navigation |
| `F` | Toggle fullscreen |
| `Escape` | Close the panel, leave fullscreen or exit performance mode |
| `Space` | Toggle the held object |
| `1`–`4` | Select Swan, Snoopy, Flowers or Dragon directly |
| `+` / `-` | Adjust scale |

The hidden panel contains camera device selection, mirror toggle, camera reset, fullscreen, the gesture guide, object info, manual previous/next, return to experience and exit. These are optional controls, not required flow steps.

## Rendering and scene

- **One particle atlas:** `src/effects.js` builds a 512×256, 4×2 canvas atlas with eight silhouettes. `src/modelParticles.js` and `src/ambientField.js` sample it through the same shader family.
- **One transition cloud:** up to 20,000 `THREE.Points` sampled from the outgoing mesh, peeling into curved object-specific paths, flowing through a short energy phase and converging onto the incoming mesh. Silhouette samples resolve before interior detail.
- **One ambient field:** `AmbientField` holds 940 points for distant motes, cuboid-edge tracers, object ambience, hand-velocity wake and pinch concentration, plus a small ripple pool.
- **One living cuboid:** eight corners and twelve edges in a single `LineSegments` draw call, with sequential self-drawing, travelling pulses, corner illumination and velocity glow. It stays visible through tracking loss and transitions.
- **Signature timing:** `dissolving` 0.45 s → `energy_cloud` 0.10 s → `materializing` 0.40 s → `settling` 0.12 s = a 1.07 s arc with overlap and queued fist, inside the 0.7–1.2 s window, with no forced hold. All values are in `src/config.js`. Legacy `energy_flow` / `particle_cloud` names remain as aliases in QA reports.
- **Transparency:** ACES filmic tone mapping, restrained bloom, soft shadows and atmospheric lighting run through an `EffectComposer`. Custom bloom alpha factors preserve the webcam underneath.
- **Quality:** HIGH keeps bloom/shadows and the full cloud; BALANCED reduces density to 70%; PERFORMANCE uses 50% cloud density and skips bloom/shadows. `QualityManager` adapts only after sustained FPS evidence.

The ambient field and cuboid are deliberately subtle: they frame the hand and object rather than adding generic glowing clutter.

## Architecture

```text
src/
├── main.js                 Application orchestration, UI, input, render loop, QA API
├── experienceFlow.js       Authoritative corrected experience FSM
├── camera.js               Webcam lifecycle, device list, contain-fit geometry and mapping
├── quality.js              Adaptive HIGH/BALANCED/PERFORMANCE controller
├── handTracking.js         MediaPipe initialization, GPU/CPU fallback
├── gestureMath.js          Landmark geometry, L pose, point direction
├── handSpatial.js          Hand metrics: span/depth scale, orientation, cuboid, anchors
├── gestures.js             Primary/control roles, pose confirmation, gesture events
├── smoothing.js            One Euro filters
├── scene.js                Three.js renderer, composer/bloom, camera, lights
├── ambientField.js         Shared ambient/wake/pinch particles and ripple pool
├── modelLoader.js          GLB loading, normalization, fade materials
├── objectController.js     Registry, transitions, placement, scale, visibility
├── animationController.js  Per-object procedural animation and AnimationMixer
├── modelParticles.js       Mesh-derived particle cloud with atlas shader
├── transitionController.js Dissolve / energy flow / materialize / settling sub-FSM
├── effects.js              Particle atlas, shader chunks, ambient sprites
├── interactionCuboid.js    Hand-anchored eight-corner/twelve-edge cuboid
├── config.js               Object registry, timing, thresholds and interaction offsets
└── style.css               Minimal HUD and responsive layout
```

Each object definition lives in `src/config.js`. Its GLB is loaded once, normalized to a consistent world size and registered with the `ObjectController`. Adding another object does not require changing the gesture system.

## Asset notes

Detailed provenance, licenses, checksums and transformation notes are in [`public/models/asset-manifest.md`](public/models/asset-manifest.md).

Snoopy is present and verified in-browser: textures load, the 96-joint skeleton binds and the `Walk` clip plays. Procedural bounce and an additive `DEF-head_07` head offset layer sit on top. The model has no ear bones, so ear motion is omitted rather than faked.

If Snoopy ever needs to be re-acquired, Sketchfab requires an authenticated account. Use the model page’s **Download 3D Model** action:

- Model: [Snoopy by Daz (@Darren.Hogan)](https://sketchfab.com/3d-models/snoopy-df94fc680c404ffeb0a7b864958600a5)
- Model license: **CC BY-NC 4.0**; attribution is required and commercial use is not permitted by the model license.
- Character rights: the model license does not independently grant rights to Peanuts/Snoopy. Keep this prototype private and non-commercial unless separate rights are obtained.

Only Snoopy has a skeleton. Swan wing flutter, Flowers stem sway and Dragon flight dynamics are procedural additions over static mesh rest poses; no skeletal animation is claimed for those three.

## Tests and verification

```bash
node --check src/*.js
npm test
npm run build
```

Current results: syntax check clean, **47/47 tests pass**, production build succeeds with only the pre-existing chunk-size warning.

### Deterministic flow QA

`assets/work/qa/flow/capture_flow.py` drives the real app in headless Chromium with an emulated canvas camera and deterministic 21-landmark fixtures injected through `window.__ARCANE__.injectHands()`. It verifies Tests A–F: no auto-spawn, coordinated cuboid + Swan activation, spatial left/right/span control, the full SWAN → SNOOPY → FLOWERS → DRAGON → SWAN sequence, role stability on crossing/occlusion, sustained primary-curl deactivation, and hidden production diagnostics. It captures all 13 required states into `assets/work/qa/flow/stages/` and lists them in `report.json → stateCaptures`.

```bash
ARCANE_URL=http://localhost:5173 python3 -u assets/work/qa/flow/capture_flow.py
```

Final definitive-flow result in `assets/work/qa/flow/report.json`: **40/40 PASS, 0 console errors**, generated 2026-11-28T12:01:56Z, final flow `camera_idle` after deliberate exit, `rejectedTransitions: 0`. Earlier non-zero runs were caused by the QA harness polling transient states and by an over-short QA grace/fade under GPU contention; the harness now reads the app's own transition log and uses QA-only timings without changing product values. Continuous recording: `assets/work/qa/flow/video/flow_demo.webm`. The 13 required screenshots are listed in `report.json → stateCaptures`; extra curl, fully-formed, span-scale and post-exit frames are also in `assets/work/qa/flow/stages/`.

The harness temporarily uses `trackingGraceMs: 30000`, `idleTimeoutMs: 60000`, `exitFadeMs: 8000` and `tracker.detect = () => null` so states and the exit fade can be observed deterministically at ~0.3 FPS software rendering. It also re-injects the same L pose during activation so the QA grace cannot expire mid-materialization. Product values remain 320 ms, 4200 ms and a 300 ms exit fade (130 ms exit hold) with live detection enabled.

### Hand-relative spatial acceptance

`assets/work/qa/flow/validate_spatial.py` drives the same emulated-camera app and asserts the measurable spatial claims against the reference video:

- **S1** per-model rendered size ÷ hand length inside the spec profiles (swan 1.283, Snoopy 0.945, flowers 1.277, dragon 1.384);
- **S2** reference composition — form up-right of the thumb contact, hand inside the cuboid at its lower-left;
- **S3** cuboid 2.20 × 1.90 hand lengths, stable to 0.0000 across switching;
- **S4** thumb–index span grows/shrinks the form, clamps at 0.72, never triggers selection;
- **S5** raw depth clamps at 1.3/0.8 while the combined span×depth scale clamps at 1.2/0.8, and hand length tracks the hand (1.045 → 1.411);
- **S6** static hand holds orientation (yaw drift 0.0000 — no turntable), hand aim yaw clamped;
- **S7** dissolve cloud follows the hand (Δ −0.823 vs hand −0.818) and stays compact (1.35 × 1.34 hand lengths);
- **S8** materialize preserves anchor, cuboid and scale;
- **S9** calibration diagnostics overlay fields present.

```bash
ARCANE_URL=http://localhost:5173 python3 -u assets/work/qa/flow/validate_spatial.py
```

Result in `assets/work/qa/flow/spatial_report.json`: **36/36 PASS, 0 console errors**. The two added checks prove the combined scale envelope at both extremes: raw span 0.72 → combined 0.8; raw depth 1.3 → combined 1.2. Screenshots are in `assets/work/qa/flow/spatial/`; `compare_reference.py` measures rendered-vs-reference frame proportions.

### Reference comparison material

`assets/work/qa/flow/make_comparisons.py` extracts the source at 5 fps from the supplied 15.87 s recording and builds seven side-by-side panels in `assets/work/qa/flow/comparisons/`. The full source frame stays visible in each panel so the hand position, cuboid area, object envelope and cloud extent can be checked against the same moment in the recording. Named source frames are also stored as `assets/work/qa/reference/at_<time>_<label>.png`; `comparisons/manifest.json` lists every pairing and evidence limitation.

The butterfly → Snoopy and tree → Swan pairings are explicit form mappings from the existing project: ARCANE has no butterfly or tree, so those panels compare spatial composition and motion character rather than silhouette identity. The cloud panels use one captured compact dissolve frame against the corresponding source cloud. Because the source panels include the TouchDesigner interface, whole-panel colour histograms are not treated as evidence; cloud colour is checked from object-derived sampling in the implementation and the compact extent/follow measurements in S7.

### Transition evidence

`assets/work/qa/transitions/capture_transitions.py` waits for `appState === 'live'`, calls `flow.enterPreview()`, disables live detection and injects a deterministic L primary. It regenerated:

- four ordered transitions with ten stages each;
- `transition-capture-report.json`: 9/9 programmatic checks PASS, 40/40 phase assertions PASS, `errors: []`;
- contact sheets in `contact-sheets/`;
- continuous `video/four-transitions.webm` and `video/four-transitions.mp4` (94.4 s, 1280×720, H.264, 25 FPS recorder output);
- raw canvas alpha `0.9758` PERFORMANCE and `0.9701` HIGH at 1280×720.

### Historical evidence

`assets/work/qa/final/` is preserved as a frozen 2026-11-25 redesign snapshot. It proves the earlier camera/layout/navigation work and real MediaPipe landmark replay, but its gesture evidence predates the corrected L activation and must not be used as proof of the current primary activation pose. The current scorecard is `assets/work/qa/flow/scorecard.md`; the older `assets/work/qa/scorecard.md` has been updated to the corrected flow as well.

## Limits of the evidence

- **Physical webcam:** re-probed on 2026-11-28. Headless Chromium returned `NotSupportedError: Not supported` and headed Chromium returned `TIMEOUT_12S`, both with 0 cycles attempted and verdict **NOT TESTED**. The final raw attempts are `assets/work/qa/flow/webcam_probe_headless_final.json` and `webcam_probe_headed_final.json`; earlier attempts remain in `webcam_probe_headless_retry.json` and `webcam_probe_headed_retry.json`, composed in `webcam_probe.json`. An OS camera exists in `system_profiler`, but Chromium could not open it. The ≥30 real-webcam gesture cycles and rapid open/close stress test remain **NOT TESTED**.
- **Landmarks:** flow-QA hands are deterministic geometry fixtures, not MediaPipe output from live hands. They prove interaction-state logic, not physical gesture recognition.
- **Rendering:** all Playwright evidence used `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device …), SwiftShader driver)`, measured roughly 0.4–5.4 FPS. Hardware-GPU performance is **NOT TESTED**; gesture→visible <120 ms, hand→object 50–80 ms and reconstruction 400–550 ms targets are **NOT MEASURABLE** in this environment.
- **Visual review:** screenshots and reference frames were compared programmatically (`compare_reference.py`) and paired full-frame in `assets/work/qa/flow/comparisons/`; the spatial checks measure form-to-hand proportions, cuboid placement, cloud extent and follow behaviour. Several earlier comparison panels were reviewed by direct image inspection; the remaining panels were validated from their measured geometry and source pairings in this session. Human aesthetic sign-off remains **NOT TESTED**.
- **Production depth:** per-finger foreground occlusion and production-grade compositing are outside scope.

## Recording

The current interaction recording is [`assets/work/qa/flow/video/flow_demo.webm`](assets/work/qa/flow/video/flow_demo.webm). It shows the corrected L activation, spatial control and full four-transition cycle under deterministic emulation. It is not physical live-hand proof.

A historical narrated 52-second demo remains at `assets/work/demo/ARCANE_Living_Aether_demo.mp4`. Its filename and narration preserve the earlier art direction; it does not document the corrected interaction flow. The transition recording at `assets/work/qa/transitions/video/four-transitions.mp4` is the authoritative visual evidence for the four transitions.

`window.__ARCANE__` exposes a deterministic QA interface including `getState()`, `getPerformance()`, `getLatency()`, `FLOW_STATES`, `selectObject()`, `setAttached()`, `injectHands()`, `beginCameraExperience()`, `beginPreview()`, `calibrate()`, `exitExperience()` and `togglePanel()`.
