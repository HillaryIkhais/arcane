"""ARCANE interaction timing — reference-derived, replaces the old slow values.

All values are seconds unless the name says otherwise. Every constant here is
measured against docs/reference_analysis.md:

  gesture recognition   <= 120 ms   (reference measured <= 100 ms)
  dissolve              200-450 ms  (reference solid-gone ~200 ms)
  materialize           250-500 ms  (reference recognizable 100-250 ms)
  full object change    500-900 ms  (with overlapping layers)
  exit                  250-500 ms  (reference ~300 ms, measured)

Rule from the spec: timers drive ANIMATION INTERPOLATION ONLY. They never
decide interaction state — that is always a gesture event (arcane_fsm.py).
"""

# --- gesture recognition -----------------------------------------------------
GESTURE_CONFIRM_FRAMES = 2      # 67 ms @30 fps; inside the 67-133 ms band
ACTIVATION_CONFIRM_FRAMES = 2   # L-pose must be stable for 2 frames (~67 ms)
EXIT_CONFIRM_FRAMES = 2         # primary curl exit recognised in ~67-133 ms
REARM_FRAMES = 2                # pose must leave a command before it re-fires

# --- session entry (cube + first object are ONE event) -----------------------
ENTRY_VISUAL_S = 0.20           # cube draw-in + swan form, simultaneous

# --- object transformation ---------------------------------------------------
DISSOLVE_S = 0.30               # solid -> object-derived particle cloud (matches object_calibration.json dissolveS)
CLOUD_LINGER_S = 0.05           # cloud settles; then idles until next command
MATERIALIZE_S = 0.35            # cloud -> recognizable -> fully formed (matches object_calibration.json materializeS)
MATERIALIZE_OVERLAP_S = 0.10    # incoming form starts before cloud clears
SETTLE_S = 0.05                 # final material/lighting settle (overlapping)
# Perceived full object-to-object change ≈ 0.30 + 0.05 + 0.35 - overlap ≈ 0.60-0.70 s

# --- session exit ------------------------------------------------------------
EXIT_VISUAL_S = 0.35            # object + cube shrink away together, in place

# --- tracking (unchanged from the proven web build) --------------------------
TRACKING_GRACE_S = 0.32         # brief occlusion holds the scene
IDLE_TIMEOUT_S = 4.2            # sustained absence returns to camera-only

# --- pose hysteresis (ported from src/gestureMath.js) ------------------------
PINCH_ON_RATIO = 0.38
PINCH_OFF_RATIO = 0.56
ACTIVATION_LATERAL_MIN = 1.4
ACTIVATION_SEPARATION_MIN = 0.9
ACTIVATION_INDEX_MIN_SCORE = 0.35
ACTIVATION_FOLDED_MAX_SCORE = 0.6
OPEN_ENTER_FRAMES = 4           # 133 ms — deliberate open palm
OPEN_EXIT_FRAMES = 2
FIST_ENTER_FRAMES = 1           # responsive close; event still gated 2 frames
FIST_EXIT_FRAMES = 3
GESTURE_CONFIDENCE_MIN = 0.65

# Exact subject order in the supplied reference recording. The final secondary
# open/fist pair wraps back to the swan shown at the start and end.
OBJECT_SEQUENCE = ("swan", "snoopy", "flowers", "dragon")
