export const APP_NAME = 'ARCANE';

export const SETTINGS = Object.freeze({
  targetFps: 30,
  maxPixelRatio: 1.75,
  cameraWidth: 1280,
  cameraHeight: 720,
  pinchOnRatio: 0.38,
  pinchOffRatio: 0.56,
  // Dedicated pinch-to-vanish interaction (primary hand), measured on the
  // PROJECTED 2D fingertip distance (pinchRatio2D): real pinches keep a 3D
  // ratio of ~0.25-0.35 because the thumb sits in front of the index plane,
  // so a 0.19 3D threshold simply never fires on a real hand. On 2D, firm
  // contact is <=0.24 palm widths; separation past 0.33 releases. Hysteresis
  // prevents landmark jitter from toggling the interaction.
  pinchVanishContactRatio: 0.24,
  pinchVanishReleaseRatio: 0.33,
  // Dissolve progress maps separation 0.33 -> 0.85 palm widths (2D): pulling the
  // fingers apart literally pulls the form apart, at whatever speed the
  // user separates. Complete separation completes the dissolve.
  pinchVanishFullRatio: 0.85,
  pinchVanishConfirmFrames: 2,
  // A real hand's maximum thumb/index opening is NOT a fixed number: one
  // person's fully-open pinch measures ~0.8, another's ~1.1. Requiring the
  // absolute full ratio froze the dissolve at ~76% forever on a real hand,
  // which also blocked the queued fist (the FSM does not advance while
  // frozen). Separation therefore ALSO completes when the opening stops
  // growing (plateau) or after a hard time cap - it can never latch.
  // Held off-contact (but under the release ratio) for this long still counts
  // as separating, so a small opening can never strand a vanished form.
  pinchVanishApartMs: 900,
  pinchSeparationPlateauMs: 280,
  pinchSeparationMaxMs: 2200,
  // Two confirmed inference frames at 30 FPS ≈ 67 ms. A deliberate pose
  // change can fire without waiting for a neutral frame or a long cooldown.
  gestureHoldMs: 67,
  gestureRearmMs: 90,
  gestureConfirmFrames: 2,
  gestureConfidenceMin: 0.65,
  // L activation is measured directly from landmark geometry, separately from
  // the general open/fist classifier. The thumb thresholds are strict; the
  // index/folded-finger score tolerates one noisy MediaPipe finger joint.
  activationLateralMin: 1.4,
  activationSeparationMin: 0.9,
  activationIndexMinScore: 0.35,
  activationFoldedMaxScore: 0.6,
  // Geometric fist test used for the primary-hand exit. A curled thumb-index
  // contact is classified as neutral by the generic classifier, so exit must
  // read the curl directly while still excluding the L pose.
  fistEnterCount: 1,
  exitExtendedMax: 0,
  fistExtensionScoreMax: 0.35,
  // One dropped inference result must not invalidate an otherwise held pose;
  // that was a major cause of "repeat the gesture five times" behaviour.
  gestureDropoutFrames: 1,
  roleLockMs: 120,
  // Three-stage flow: L-pose activation is confirmed in two inference frames
  // (~67 ms), the environment draws in, then the first form materializes.
  activationHoldMs: 70,
  // Reference: first visual response ~60-100 ms after the gesture, so the
  // environment draw-in is short; the first form materializes with it.
  environmentEnterMs: 80,
  // Primary-hand fist exit, reference-aligned: ~130 ms confirmed hold plus a
  // 300 ms fade (~430 ms total) instead of the old 900+700 ms, which felt
  // unresponsive. The gesture interpreter already confirms the pose over
  // multiple frames, so a brief hold still guards against an accidental flex.
  exitHoldMs: 130,
  exitFadeMs: 300,
  // Brief occlusion keeps the scene; sustained absence returns to camera idle.
  trackingGraceMs: 320,
  idleTimeoutMs: 4200,
  // Signature transition timing (seconds). Gestures stay live throughout.
  // Reference-measured (frame analysis of the source video): open palm ->
  // coloured smoke ~0.5-0.75 s, fist -> next form condensed ~0.5 s, whole
  // change ~1.1-1.25 s. Arc here: 0.50 + 0.08 + 0.42 + 0.06 = 1.06 s, with
  // the incoming form starting before the outgoing one is fully gone.
  disintegrateDuration: 0.5,
  energyFlowDuration: 0.08,
  materializeDuration: 0.42,
  settleDuration: 0.06,
  holdDuration: 0,
  bloomStrength: 0.22,
  bloomRadius: 0.25,
  bloomThreshold: 1.0,
  particleCount: 32000,
  minObjectScale: 0.58,
  maxObjectScale: 1.72,
  defaultObjectScale: 1,
  targetWorldSize: 1.25,
  bouquetWorldSize: 1.45,
  smoothing: 0.22,
});

/**
 * Hand-relative spatial control.
 *
 * Everything the forms and the interaction volume are sized or oriented by is
 * expressed against the live hand, never against fixed world constants:
 *
 *  - span/depth  continuously scale the selected form around baselines
 *                captured once, at activation;
 *  - the cuboid  is a fixed multiple of hand length, so it tracks the viewer
 *                and stays stable while the object beneath it changes;
 *  - orientation comes from the hand and is clamped to a restrained range —
 *                there is no turntable spin anywhere in this system.
 */
export const HAND_SCALE = Object.freeze({
  // Thumb-index span → scale. `deadband` is in palm-width ratio units.
  spanDeadband: 0.1,
  spanGain: 1.6,
  spanFactorMin: 0.72,
  spanFactorMax: 1.5,
  // Apparent hand size → depth zoom, clamped so the form cannot vanish.
  depthGain: 1,
  depthFactorMin: 0.8,
  depthFactorMax: 1.3,
  // Combined span × depth envelope around each model's calibrated base scale.
  // Two complementary inputs must not compound into an oversized form.
  scaleFactorMin: 0.8,
  scaleFactorMax: 1.2,
  // Hand-derived orientation limits, in radians.
  orientationYawLimit: 0.5,
  orientationPitchLimit: 0.35,
  orientationRollLimit: 0.45,
  // Velocity banking: a fast lateral move leans the form a little, then it
  // settles. Kept inside the same restrained roll budget as the idle sway.
  bankGain: -0.02,
  bankLimit: 0.14,
  // Interaction volume, in hand lengths (reference ≈ 0.42 frame wide).
  // Slightly tighter than before so the forms fill the volume the way the
  // reference composition does, instead of floating in empty margins.
  cuboidWidthMul: 2.24,
  cuboidHeightMul: 1.98,
  cuboidDepthMul: 1.5,
  // The box sits up-right of the thumb contact so the hand reads at its
  // lower-left edge, matching the reference composition. y = 0.42 is the
  // reference frame's thumb→box-center vertical drop (0.43 HL): it puts the
  // hand in the lower third of the volume, as in ref_08.4 / ref_03.9.
  cuboidCenterOffset: Object.freeze({ x: 0.7, y: 0.42, z: 0 }),
  // Per-object size is `sizeRatio × handLengthWorld`, so the ratio is the
  // only per-model size knob. `measure` picks which bbox edge it applies to.
  scaleMin: 0.35,
  scaleMax: 3,
  // Fallback hand length (world units) for preview/no-hand frames. It is the
  // value that reproduces the previous fixed 2.3 × 2.05 × 1.4 box.
  defaultHandLengthWorld: 1.05,
});

/**
 * The reference composition is a fixed relationship, not four identical
 * bounding boxes. The hand region keeps the interaction on the viewer-left,
 * while per-model offsets lift each form off the palm without covering the
 * face. Values are world units at the interaction plane.
 */
export const INTERACTION = Object.freeze({
  // Screen-space limits for the index-tip anchor. The vertical range starts
  // high enough that an extended index finger can lift the form above itself.
  handRegion: Object.freeze({ minX: 0.18, maxX: 0.52, minY: 0.18, maxY: 0.78 }),
  // Primary reference is the index fingertip; this display-space offset places
  // the form around and above the pointing hand rather than on the fingertip.
  pointAnchorBlend: 0.8,
  pointAnchorOffset: Object.freeze({ displayX: 0, y: -0.075 }),
  cuboidOffset: Object.freeze({ x: 0.18, y: 0.12, z: -0.12 }),
  previewPoint: Object.freeze({ x: 0.34, y: 0.56 }),
  // Filtering and prediction happen in NORMALIZED camera space, then map to
  // world once. A ~9 Hz One Euro floor keeps stationary hands stable without
  // the ~100 ms lag of the old 1.35 Hz filter; beta raises the cutoff while
  // the hand is moving so the object does not trail fast gestures.
  anchorLambda: 30,
  anchorFollowLambda: 34,
  anchorMinCutoff: 9,
  anchorBeta: 0.35,
  anchorDCutoff: 1.5,
  anchorPredictMs: 25,
  anchorMaxPredictNorm: 0.03,
  anchorDepthScale: 2.4,
  cuboidLambda: 9,
});

/**
 * The reference composition is a fixed relationship, not four identical
 * bounding boxes.
 *
 * Each form carries three spatial facts measured from its own geometry:
 *
 *  - `anchorNorm`  the bbox-normalized point that touches the hand — the
 *                  swan's lower body, Snoopy's feet, the bouquet's stem base,
 *                  the dragon's lower body/tail. The loader re-centres the
 *                  model so this point, not its middle, sits at the pivot.
 *  - `sizeRatio`   the form's measured height (or wingspan, for the dragon)
 *                  in hand lengths. This is the only size knob per model.
 *  - `contactOffset` where that anchor point rests relative to the thumb tip,
 *                  in hand lengths, placing each form up-right of the hand.
 *
 * Values are in hand lengths / normalized bbox units, never world units, so
 * they hold at any camera distance.
 */
export const OBJECT_DEFINITIONS = Object.freeze([
  Object.freeze({
    id: 'swan',
    label: 'Swan',
    shortLabel: 'Swan',
    assets: ['/models/swan.glb'],
    aura: 0x9feaff,
    particle: 0xbdefff,
    personality: 'swan',
    targetSize: 1.35,
    measure: 'y',
    sizeRatio: 1.62,
    spanMultiplier: 1,
    anchorNorm: Object.freeze({ x: 0.5, y: 0.2, z: 0.5 }),
    contactOffset: Object.freeze({ x: 0.7, y: 0.12, z: 0 }),
  }),
  Object.freeze({
    id: 'snoopy',
    label: 'Snoopy',
    shortLabel: 'Snoopy',
    assets: ['/models/snoopy.glb'],
    aura: 0xffd98a,
    particle: 0xfff0b0,
    personality: 'snoopy',
    targetSize: 1.2,
    restricted: true,
    measure: 'y',
    sizeRatio: 1.55,
    spanMultiplier: 1.1,
    anchorNorm: Object.freeze({ x: 0.5, y: 0.05, z: 0.5 }),
    contactOffset: Object.freeze({ x: 0.7, y: 0.08, z: 0 }),
  }),
  Object.freeze({
    id: 'flowers',
    label: 'Flowers',
    shortLabel: 'Flowers',
    assets: ['/models/flower_bouquet.glb'],
    aura: 0xff7cae,
    particle: 0xffb5cc,
    personality: 'flowers',
    targetSize: 1.5,
    measure: 'y',
    sizeRatio: 1.8,
    spanMultiplier: 0.9,
    anchorNorm: Object.freeze({ x: 0.5, y: 0.05, z: 0.5 }),
    contactOffset: Object.freeze({ x: 0.7, y: -0.05, z: 0 }),
  }),
  Object.freeze({
    id: 'dragon',
    label: 'Dragon',
    shortLabel: 'Dragon',
    assets: ['/models/dragon.glb'],
    aura: 0xff8a45,
    particle: 0xffc16b,
    personality: 'dragon',
    targetSize: 1.3,
    measure: 'x',
    sizeRatio: 1.8,
    spanMultiplier: 1.15,
    anchorNorm: Object.freeze({ x: 0.5, y: 0.3, z: 0.5 }),
    contactOffset: Object.freeze({ x: 0.7, y: 0.3, z: 0 }),
  }),
]);

export const OBJECT_BY_ID = new Map(OBJECT_DEFINITIONS.map((definition) => [definition.id, definition]));

export const OBJECT_ANIMATIONS = Object.freeze({
  swan: Object.freeze({
    rotationDuration: 12,
    floating: true,
    particles: true,
  }),
  snoopy: Object.freeze({
    rotationDuration: 10,
    floating: true,
    particles: true,
  }),
  flowers: Object.freeze({
    rotationDuration: 16,
    floating: true,
    particles: true,
  }),
  dragon: Object.freeze({
    rotationDuration: 10,
    floating: true,
    particles: true,
  }),
});

export function nextObjectId(currentId, direction = 1) {
  const currentIndex = Math.max(
    0,
    OBJECT_DEFINITIONS.findIndex((definition) => definition.id === currentId),
  );
  const count = OBJECT_DEFINITIONS.length;
  const nextIndex = (currentIndex + direction + count) % count;
  return OBJECT_DEFINITIONS[nextIndex].id;
}
