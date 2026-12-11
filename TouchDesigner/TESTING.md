# Testing ARCANE

**Status: PAUSED.** The browser app at the repository root (`npm run dev`)
is the canonical, actively developed implementation. This TouchDesigner
project is a separate, dormant rebuild: it is not launched by default, its
saved `ARCANE.toe` binary does not reflect recent source fixes until the
network is rebuilt in TouchDesigner, and its particle cloud is still the
older pre-scattered geometry rather than a per-fragment animated dissolve.
Fixes land in the browser app first; do not test this project expecting
browser-side changes to appear here.

## Launch policy (source default: camera OFF)

The builder writes `camera_on_start = 0`, so opening `ARCANE.toe` does
**not** grab the camera and does **not** open the output window. To run it:

```sh
python3 TouchDesigner/tools/arcane_ctl.py start    # opens TD if needed
python3 TouchDesigner/tools/arcane_ctl.py camera on
python3 TouchDesigner/tools/arcane_ctl.py window open
```

The borderless 1920x1080 **ARCANE** window opens only once the camera is
active. Press `Escape` while it has focus, or run
`python3 TouchDesigner/tools/arcane_ctl.py window close`, to close just
that window; `python3 TouchDesigner/tools/arcane_ctl.py stop` quits
TouchDesigner. `camera off` writes `camera_on_start=0` so a later launch
never silently grabs the camera again.

## A. Cold-start test (the real one)

1. Run the three commands above (or open `TouchDesigner/ARCANE.toe`, then
   `camera on` and `window open`).
2. Wait ~5 seconds. The borderless **ARCANE** window should open.
3. Check the tracker:

   ```sh
   tail -5 TouchDesigner/tracker.log
   ```

   You want a line like
   `ARCANE tracker: shared ring arcane_cam -> udp 127.0.0.1:7100, controller = your left hand`.
   TouchDesigner owns the camera and feeds the tracker through that ring, so
   the webcam background stays live at the same time. If the line says
   `could not open camera`, a manual tracker is already running — quit it,
   then reopen the project.
4. Stand about 1.5–2 m back so both hands are in frame, with a plain
   background behind you.

## B. Gesture walk (mirror the reference)

| Step | Hand | Gesture | Expected |
|---|---|---|---|
| 1 | Left (primary) | L-shape: index + thumb out, three fingers curled | cube + swan appear together |
| 2 | Left | move slowly | object follows position / orientation / scale |
| 3 | Right (secondary) | open palm, hold ~0.5 s | swan dissolves into its own particles |
| 4 | Right | fist | next object materialises (Snoopy) |
| 5 | Right | open, then fist | flowers |
| 6 | Right | open, then fist | dragon |
| 7 | Right | open, then fist | back to swan |
| 8 | Left | fist, hold ~0.5 s | object + cube leave, pure webcam |

What "correct" looks like:

- **No green dots anywhere.** Green dots mean you started
  `START TRACKER.command --show`; that is the debug preview, not ARCANE.
- The cube/frame stays visible through every object change.
- The cloud keeps the outgoing object's silhouette and colours; it is not a
  generic explosion.
- Dissolve and materialise overlap (the next object forms while the old cloud
  is still visible).
- Exit returns to a clean webcam image with no cube and no object.

## C. Visual-only test (no hands, no camera)

The synthetic source still works and takes priority over the tracker:

1. Select `INPUT/synth`, set `enabled = 1`.
2. Set `primary` / `secondary` to `none`, `point`, `open`, or `fist`.
3. Watch the ARCANE window. `point` summons, `open` dissolves, `fist` advances
   (secondary) or exits (primary).

This is how the committed evidence in `assets/work/qa/v9/` was produced.

## D. If something is wrong

| Symptom | Check |
|---|---|
| Only the webcam, nothing appears | `tracker.log`; is a hand detected? Is `INPUT/synth` disabled? |
| Green dots | A manual tracker with `--show` is running. Quit it; reopen the project. |
| ARCANE window missing | It may be behind another fullscreen app. `Cmd-Tab` to TouchDesigner, or pulse `Open` on `/ARCANE/OUTPUT/window`. |
| ARCANE window is black | Fixed: the window's `winop` must point at `/ARCANE/OUTPUT/final`. If it is ever empty, set it — a window with no operator opens black even when the TOP is live. |
| Background too dark / washed out | The webcam lift is adaptive (targets 0.40 mean). If it still looks wrong, check `INPUT/webcam_lift`. |
| Left/right reversed | Launch the manual tracker with `--fix-handedness`, or set `--primary right`. |
| Nothing at all | Confirm TDMCP is Active and `OUTPUT/final` is cooking (0 errors). |

## E. What is still not proven

A real hand performing the full sequence, human sign-off against the
reference, and hardware latency. The automated tiers (101 logic, 26 in-TD, 27
UDP) prove the code path, not the physical experience. `assets/work/qa/v17/`
contains the current look (contact sheet + automated arc video); the live
window shot in that folder is the real output window, not a TOP export.