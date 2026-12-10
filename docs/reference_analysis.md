# ARCANE — Reference Video Frame Analysis (source of truth)

Source: `/Users/ikhaisoshuare/Downloads/WhatsApp Video 2026-11-22 at 08.00.45.mp4`
(15.867 s, 30 fps, 476 frames, 908×576, h264 + aac).

Method: frames extracted at 10 fps into timestamped contact sheets
(`assets/work/reference_analysis/make_sheets.py` → `sheets/*.png`), each cell
labelled with its exact video time. Sheet contents were verified against the
source by pixel-diffing each sheet's first cell against an independently
extracted frame at the same timestamp (best match = correct window for all six
sheets). The recording is a screen capture of a **TouchDesigner** project — the
TouchDesigner timeline/transport UI is visible at the bottom of every frame.

## 1. Session lifecycle (measured)

| Video time | Event |
|---|---|
| 0.00 – 0.79 s | **IDLE.** Camera only. No cube, no object, no particles, no UI. |
| 0.80 s | Primary hand (viewer-left) forms the activation pose: index up, thumb out, other fingers curled. |
| **0.90 s** | **Cube AND first object visible in the same frame** (both drawing in). |
| 1.00 s | Entry complete: cube fully drawn, object fully formed. |
| 10.60 s | Primary hand still in the pointing/activation configuration. |
| **10.70 s** | Primary hand has curled to a fist → **object and cube begin shrinking together, in place.** |
| 10.80 s | Object nearly gone, cube outline contracting. |
| 10.90 s | Only a small cube fragment remains. |
| **11.00 s** | **Object + cube gone.** |
| 11.10 s+ | Camera-only IDLE again; hands lowered. |

**Activation:** gesture formed at 0.80 → first visible response at 0.90 =
**≤100 ms gesture→visible**. Cube and object are one command, no stagger.
Entry animation completes in **~200 ms**.

**Exit:** primary curl → shutdown begins same frame (≤100 ms) → fully camera-only
in **~300 ms (10.70 → 11.00)**. The object and cube disappear **together**,
scaling down **in place** (no re-centring, no particle burst, no lingering
particles, no timeout). This is the 10.5–11.0 s window that corrects the
"cube stays forever" assumption.

## 2. Object switching (measured, one transition per sheet)

Sheet `B_dissolve1` — lilies → dragon (2.30–4.20 s):

| Time | Event |
|---|---|
| 2.40 s | Secondary hand (viewer-right) fully OPEN palm; object intact. |
| 2.50 s | Object already fragmenting into pink/green particles. |
| 2.60 s | Solid object gone; dense object-coloured cloud inside the cube. |
| 3.20 s | Secondary hand closes to FIST (cloud still present, waiting on the user). |
| 3.30 s | Cloud shifts toward the incoming object's colours. |
| 3.40 s | Incoming dragon silhouette recognizable inside the cloud. |
| 3.60 s | Dragon fully formed. |

Sheet `C_dragon_butterfly` (4.80–6.20 s): red cloud until 5.30 → fist at 5.40 →
blue butterfly recognizable at **5.50** → fully formed **5.70**.

Sheet `D_butterfly_tree` (6.80–8.20 s): blue cloud 6.80–7.40 → fist at 7.60 →
cloud contracts 7.70 → tree recognizable **7.80** → fully formed **7.90**.

Sheet `E_tree_flowers` (8.80–10.20 s): green cloud 8.80–9.40 → fist ≈9.50 →
flowers recognizable ≈9.80 → fully formed ≈10.00.

### Derived system timings (excluding the human's own reaction time)

| Measure | Reference value | Target from spec |
|---|---|---|
| Open palm → first visible fragmentation | **≤100 ms** | ≤120 ms |
| Open palm → solid object gone | **~200 ms** | 200–450 ms |
| Fist → incoming object recognizable | **100–250 ms** | 100–250 ms |
| Fist → fully formed | **~300–400 ms** | 250–500 ms |
| Full dissolve+form (system portion) | **~500–700 ms** | 500–900 ms |
| Gesture recognition → state change | **≤100 ms** | ≤120 ms |
| Exit: curl → camera only | **~300 ms** | 250–500 ms |

The apparent multi-second gaps between transitions are **the user taking time
to change hand poses**, not system dead time. The cloud idles harmlessly while
waiting for the next command.

## 3. Structural facts that must hold in ARCANE

1. **IDLE is truly empty** — camera only, nothing floating.
2. **Cube + first object = one activation event** (same frame, ≤100 ms).
3. **Cube persists** through every object change — never recreated, never
   relocated, never re-animated. Only objects change.
4. **Open palm = dissolve, fist = next object**, discrete one-shot commands.
   Holding a pose does not re-trigger (the cloud does not restart while the
   open palm is held at 2.60–3.10 s).
5. **Particles originate from the object's own volume and colours** — pink/green
   lilies, red dragon, blue butterfly, green tree. The cloud stays compact
   inside the cube; it never explodes across the frame or covers the face.
6. **The next object forms out of the still-present cloud** (overlap): the cloud
   is the bridge, not a sequential "dissolve → wait → materialize" slideshow.
7. **Continuous anchor** — the incoming object forms where the outgoing one was
   (viewer-left, hand-relative), never at screen centre.
8. **Primary exit ends the whole session**: object + cube disappear together,
   in place, ~300 ms, back to camera-only. Secondary fist only ever means
   "next object".
9. **No timeout ever drives interaction state.**

## 4. ARCANE mapping

The reference's first form is a lily bouquet; per the ARCANE spec the sequence
is **SWAN → SNOOPY → FLOWERS → DRAGON → SWAN**, with the Swan summoning with
the cube. Everything else in this analysis applies verbatim.

The reference's exit pose is the primary hand leaving the pointing/L
configuration into a deliberate curl/fist — this matches ARCANE's existing
primary-curl exit design, only its timing must drop from 900 ms hold + 700 ms
fade to ≤120 ms recognition + ~350 ms visual shutdown.
