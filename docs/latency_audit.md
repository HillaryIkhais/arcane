# ARCANE — Gesture/Transition Latency Audit (existing web build vs reference)

Purpose: name the exact places that make the current web implementation feel
slow, measured against `docs/reference_analysis.md`. These values are the
source for the TouchDesigner build's `scripts/timing.py` and for any retained
web fallback.

Pipeline audited:
`camera frame → MediaPipe inference → gesture classification → flow state →
animation phase → Three.js render`.

## A. Gesture recognition (target: ≤120 ms, reference measured ≤100 ms)

| # | Location | Current | Verdict vs reference | Change |
|---|---|---|---|---|
| A1 | `src/config.js:14` `gestureConfirmFrames: 2` | 2 frames ≈ 67 ms @30 fps | ✅ inside 67–133 ms band | keep |
| A2 | `src/config.js:12-13` `gestureHoldMs: 67`, `gestureRearmMs: 90` | 67 / 90 ms | ✅ responsive, still one-shot | keep |
| A3 | `src/config.js:35` `activationHoldMs: 70` | +70 ms after confirm before `ACTIVATION_DETECTED` | ⚠️ adds delay on top of the 2-frame confirm (≈137 ms total) | reduce to 0–33 ms; let the 2-frame confirm be the only gate |
| A4 | `src/config.js:36` `environmentEnterMs: 180` | `ENVIRONMENT_ENTERING → INITIAL_MATERIALIZATION` state delay | ❌ 180 ms of artificial staging between cube and object states | set 0; cube + Swan start on one event (visuals run as parallel layers) |
| A5 | `src/config.js:39` `exitHoldMs: 900` | 900 ms the primary curl must be held before `DEACTIVATING` | ❌ 9× the ≤120 ms target; the biggest single "exit feels like a timeout" cause | 133 ms (2 confirm frames + 1 frame margin) |
| A6 | `src/config.js:40` `exitFadeMs: 700` | 700 ms visual exit | ❌ outside 250–500 ms | 350 ms |
| A7 | `src/handTracking.js` + `src/main.js` `detectHands()` | 2-frame MediaPipe WASM inference, rAF-driven when frame callbacks unavailable | ✅ 33–66 ms typical on CPU | keep; never add buffering/queues |
| A8 | `src/gestures.js` role lock / `roleLockMs: 120` | 120 ms before role re-assign | ✅ prevents primary/secondary swaps | keep |

## B. Transitions (target: dissolve 200–450 ms, materialize 250–500 ms, full arc 500–900 ms)

| # | Location | Current | Verdict | Change |
|---|---|---|---|---|
| B1 | `src/config.js:47` `disintegrateDuration: 0.45` | 450 ms | ⚠️ at the slow edge; reference solid-gone ≈200 ms | 0.30 |
| B2 | `src/config.js:48` `energyFlowDuration: 0.10` | 100 ms hand-off | ✅ | keep 0.10 |
| B3 | `src/config.js:49` `materializeDuration: 0.40` | 400 ms | ⚠️ reference recognizable at 100–250 ms, fully formed 300–400 ms | 0.35 with silhouette-visible-by-50% curve |
| B4 | `src/config.js:50` `settleDuration: 0.12` | 120 ms | ✅ | keep |
| B5 | total B1–B4 | **1.07 s** sequential | ❌ outside 500–900 ms | overlap layers: incoming object starts ~150 ms before the cloud clears → perceived ≈600–700 ms |
| B6 | `src/objectController.js` `select()` | cloud finish + `switchImmediate()` then reveal | ⚠️ correct structure (no teleport, anchor inherited) | keep; drive with the new durations |

## C. Tracking/anchoring (target: object feels attached, no floaty lag)

| # | Location | Current | Verdict | Change |
|---|---|---|---|---|
| C1 | `src/config.js:135-141` One-Euro `anchorMinCutoff: 9`, `anchorBeta: 0.35`, `anchorPredictMs: 25` | ~9 Hz floor + 25 ms prediction | ✅ already low-lag (old 1.35 Hz filter was the historical lag source) | keep; do not raise smoothing |
| C2 | `src/config.js:59` `smoothing: 0.22` | object follow damping | ✅ | keep; verify visually, raise only if jitter |
| C3 | `src/config.js:144` `cuboidLambda: 9` | cuboid follow lag | ✅ stable, not part of gesture latency | keep |

## D. State machine (target: gesture drives state, never timers)

| # | Location | Current | Verdict | Change |
|---|---|---|---|---|
| D1 | `src/experienceFlow.js` | explicit allowed-transition table; `DEACTIVATING` entered only from `notePrimaryExit()` (gesture), never by timer | ✅ matches spec §20 | port as-is to TD |
| D2 | `src/experienceFlow.js` timed fade fallback | `update()` completes deactivation after `exitFadeMs` | ✅ animation interpolation only; the *decision* was gesture-made | keep, but at 350 ms |
| D3 | idle/tracking timeouts (`trackingGraceMs`, `idleTimeoutMs`) | return to camera-only after tracking loss | ✅ recovery path, not an exit command; brief loss holds state | keep |

## E. Environment caveats (do not mistake for product latency)

- All prior QA ran under **SwiftShader software rendering (~0.3–5 FPS)**, so
  measured latencies there are NOT product numbers (`?qa` overrides: grace 30 s,
  idle 60 s, exit fade 8 s, `tracker.detect = () => null`).
- Hardware-GPU latency and ≥30 real-webcam gesture cycles remain **NOT TESTED**.

## Bottom line

The five code-level changes that make the experience feel immediate:
`activationHoldMs 70→~0`, `environmentEnterMs 180→0`,
`exitHoldMs 900→133`, `exitFadeMs 700→350`,
`disintegrate 0.45→0.30` + overlapping materialization (perceived arc ≈0.6–0.7 s).
Everything else in the existing pipeline is already at reference-class latency.
