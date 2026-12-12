import * as THREE from 'three';
import './style.css';
import { HAND_SCALE, INTERACTION, nextObjectId, OBJECT_BY_ID, OBJECT_DEFINITIONS, SETTINGS } from './config.js';
import {
  applyCameraLayout,
  getCameraInfo,
  listCameras,
  normalizedToViewport,
  startCamera,
} from './camera.js';
import { ExperienceFlow, FLOW_STATES } from './experienceFlow.js';
import { activationPose } from './gestureMath.js';
import {
  combinedScaleFactor,
  cuboidDims,
  depthScaleFactor,
  handLengthWorld,
  handMetrics,
  handOrientation,
  spanScaleFactor,
  thumbContactAnchor,
} from './handSpatial.js';
import { GestureInterpreter } from './gestures.js';
import { HandTracker } from './handTracking.js';
import { ModelLoader } from './modelLoader.js';
import { ObjectController } from './objectController.js';
import { QualityManager, QUALITY_LEVELS } from './quality.js';
import { ARScene } from './scene.js';
import { OneEuroVector3 } from './smoothing.js';
import { TRANSITION_PHASES } from './transitionController.js';

const elements = {
  canvas: document.querySelector('#ar-canvas'),
  stage: document.querySelector('#camera-stage'),
  video: document.querySelector('#webcam'),
  guide: document.querySelector('#camera-guide'),
  calibrateButton: document.querySelector('#calibrate-button'),
  liveHud: document.querySelector('#live-hud'),
  trackingDot: document.querySelector('#tracking-dot'),
  objectLabel: document.querySelector('#object-label'),
  hint: document.querySelector('#hint'),
  panelToggle: document.querySelector('#panel-toggle'),
  panel: document.querySelector('#control-panel'),
  panelClose: document.querySelector('#panel-close'),
  cameraSelect: document.querySelector('#camera-select'),
  refreshCameras: document.querySelector('#refresh-cameras'),
  mirrorToggle: document.querySelector('#mirror-toggle'),
  resetCamera: document.querySelector('#reset-camera'),
  fullscreenButton: document.querySelector('#fullscreen-button'),
  panelObject: document.querySelector('#panel-object'),
  previousObject: document.querySelector('#previous-object'),
  nextObject: document.querySelector('#next-object'),
  returnButton: document.querySelector('#return-button'),
  exitButton: document.querySelector('#exit-button'),
  startScreen: document.querySelector('#start-screen'),
  startButton: document.querySelector('#start-button'),
  settingsButton: document.querySelector('#settings-button'),
  previewButton: document.querySelector('#preview-button'),
  toast: document.querySelector('#toast'),
  loadingRibbon: document.querySelector('#loading-ribbon'),
  loadingText: document.querySelector('#loading-text'),
};

const scene = new ARScene(elements.canvas, SETTINGS);
const tracker = new HandTracker();

const app = {
  state: 'entry',
  mirror: true,
  selectedDeviceId: '',
  cameraHandle: null,
  trackerReady: false,
  experienceStarted: false,
  previewMode: false,
  calibrated: false,
  trackingCount: 0,
  lastTrackingCount: 0,
  lastDetectionTime: -Infinity,
  lastVideoTime: -1,
  lastMediaTime: -1,
  // Some webcams keep delivering frames while metadata.mediaTime never
  // advances. Detection must not starve when that happens: count repeats and
  // fall back to the presented-frame callback clock after two of them.
  repeatedMediaFrames: 0,
  // Guard-level counters so the diagnostics overlay shows exactly which
  // early return (if any) is starving inference.
  detectStats: { calls: 0, busy: 0, rate: 0, media: 0, ready: 0, nulls: 0, errors: 0 },
  detecting: false,
  latestResultTimestampMs: null,
  latestResultAgeMs: null,
  inferenceMs: 0,
  inferenceFrames: 0,
  inferenceFps: 0,
  lastFrameTime: performance.now(),
  elapsed: 0,
  toastTimeout: null,
  hintTimeout: null,
  lastHintKey: '',
  deactivationStartedAt: null,
  assetStates: new Map(),
  cameraFrames: 0,
  renderFrames: 0,
  perfWindowStart: performance.now(),
  cameraFps: 0,
  renderFps: 0,
  videoFrameCallbackId: null,
  usesVideoFrameCallback: false,
  diagnosticsVisible: false,
};

const gestures = new GestureInterpreter(SETTINGS, { mirror: app.mirror });
const controller = new ObjectController(scene, new ModelLoader(), SETTINGS, updateAssetState);

/**
 * Authoritative three-stage experience flow. The gesture interpreter only
 * recognises poses; it never decides which stage the experience is in.
 */
const flow = new ExperienceFlow({
  settings: SETTINGS,
  onStateChange: (state, previous) => {
    // Leaving camera idle = the viewer just activated: their hand at this
    // moment defines the neutral span and depth. Returning to idle drops the
    // baselines so the next activation recalibrates against a fresh hand.
    if (state === FLOW_STATES.CAMERA_IDLE) {
      resetSpatialBaseline();
    } else if (previous === FLOW_STATES.CAMERA_IDLE) {
      calibrateSpatialBaseline();
    }
  },
  onEnvironment: () => {
    // Cuboid, corner nodes, spatial field and the first object are one
    // activation event. Select/attach here so the Swan begins forming in the
    // same frame the cuboid starts drawing, not after a separate timer.
    controller.select(OBJECT_DEFINITIONS[0].id);
    controller.setAttached(true);
    updateObjectLabel();
    showHint('Spatial field online', 'environment', 2200);
  },
  onInitialMaterialize: () => {
    showHint('The Swan takes shape beside your hand', 'initial-materialization', 2600);
  },
  onDeactivate: () => {
    gestures.rearmPinchInteraction();
    // A sustained primary fist closes the space. The object dissolves in
    // place; the render loop fades the same cuboid instead of rebuilding it.
    app.deactivationStartedAt = performance.now();
    controller.startDisintegration({ autoMaterialize: false });
    showHint('Spatial field closing…', 'deactivation', 1800);
  },
  onTrackingLost: () => {
    showHint('Holding the last position…', 'tracking-hold', 1600);
  },
  onIdle: () => {
    app.deactivationStartedAt = null;
    // Session reset (incl. prolonged tracking loss): detector, controller
    // and flow all return to ready together - nothing stays latched.
    gestures.rearmPinchInteraction();
    controller.setAttached(false);
    controller.reset();
    scene.setCuboidTarget(null, false);
    updateObjectLabel();
    if (app.experienceStarted && !app.previewMode) {
      showHint('Raise your viewer-left hand in an L shape to begin', 'reactivate', 3600);
    }
  },
});

/**
 * Latency instrumentation. Every value is derived from real timestamps:
 * - gesture → first visible response: accepted event instant to first render
 * - hand → object: newest landmark sample to the render that consumed it
 * - reconstruction: accepted materialization to the first ACTIVE render
 */
const latencyTracker = {
  pendingEvent: null,
  pendingCompleteAt: null,
  firstResponseMs: -1,
  lastFirstResponseMs: -1,
  handObjectMs: -1,
  lastHandObjectMs: -1,
  transitionCompleteMs: -1,
  lastTransitionCompleteMs: -1,
  gestureDetectedAt: null,
  lastEventMeta: null,
};

function applyQuality(level) {
  scene.setQuality(level);
  controller.cloud.setDensity(level.cloudDensity);
}

const quality = new QualityManager({ onChange: applyQuality });

/** Latest smoothed world-space anchor of the viewer-left hand. */
const primaryAnchor = new THREE.Vector3(0, 0, 0);
const targetAnchor = new THREE.Vector3(0, 0, 0);
const previousPrimaryAnchor = new THREE.Vector3(0, 0, 0);
const cuboidAnchor = new THREE.Vector3(0, 0, 0);
const handVelocityVector = new THREE.Vector3();
const pinchWorld = new THREE.Vector3();

/**
 * Hand-relative spatial inputs. `baselineSpan` / `baselineApparent` are
 * captured once when the experience leaves CAMERA_IDLE — the activation hand
 * defines "neutral", and every later span/depth factor is a ratio around it.
 */
const spatial = {
  metrics: null,
  baselineSpan: null,
  baselineApparent: null,
  calibrated: false,
  handLengthWorld: HAND_SCALE.defaultHandLengthWorld,
  spanFactor: 1,
  depthFactor: 1,
  scaleFactor: 1,
  orientation: { yaw: 0, pitch: 0, roll: 0 },
};

/**
 * Capture the activation baselines. Called on the flow transition out of
 * CAMERA_IDLE (with whatever metrics are current) and, if no hand was seen
 * yet, opportunistically on the first detection afterwards.
 */
function calibrateSpatialBaseline(metrics = spatial.metrics) {
  if (!metrics || !Number.isFinite(metrics.span) || !Number.isFinite(metrics.apparentSize)) {
    return false;
  }
  spatial.baselineSpan = metrics.span;
  spatial.baselineApparent = metrics.apparentSize;
  spatial.calibrated = true;
  return true;
}

function resetSpatialBaseline() {
  spatial.baselineSpan = null;
  spatial.baselineApparent = null;
  spatial.calibrated = false;
  spatial.spanFactor = 1;
  spatial.depthFactor = 1;
  spatial.scaleFactor = 1;
}

/**
 * Filtering lives in NORMALIZED camera space, never in world space. Mixing a
 * 0–1 landmark coordinate with a world-space Vector3 was the root cause of the
 * form drifting toward the origin and lagging the hand.
 */
const palmFilter = new OneEuroVector3({
  minCutoff: SETTINGS.anchorMinCutoff ?? 9,
  beta: SETTINGS.anchorBeta ?? 0.35,
  dCutoff: SETTINGS.anchorDCutoff ?? 1.5,
});
let primaryVisible = false;
let previousPrimaryVisible = false;
let handSpeed = 0;
let pinchActive = false;
let pinchCandidateActive = false;
let lastPhase = controller.getTransitionState().phase;
let handSampleReceivedAt = null;

/** Latest gesture snapshot for diagnostics */
let latestSnapshot = null;

/** Missed/duplicate event counters for QA */
let missedCount = 0;
let duplicateCount = 0;

function showToast(message, type = 'error') {
  window.clearTimeout(app.toastTimeout);
  elements.toast.textContent = message;
  elements.toast.className = `toast${type === 'success' ? ' toast--success' : ''}`;
  elements.toast.hidden = false;
  app.toastTimeout = window.setTimeout(() => {
    elements.toast.hidden = true;
  }, 5000);
}

function showHint(message, key = message, durationMs = 2600) {
  if (app.lastHintKey === key && !elements.hint.hidden && elements.hint.classList.contains('is-visible')) {
    return;
  }
  app.lastHintKey = key;
  window.clearTimeout(app.hintTimeout);
  elements.hint.textContent = message;
  elements.hint.classList.add('is-visible');
  app.hintTimeout = window.setTimeout(() => {
    elements.hint.classList.remove('is-visible');
    app.lastHintKey = '';
  }, durationMs);
}

function setLoading(text) {
  if (!text) {
    elements.loadingRibbon.hidden = true;
    return;
  }
  elements.loadingText.textContent = text;
  elements.loadingRibbon.hidden = false;
}

function setAppState(state) {
  app.state = state;
  elements.startScreen.classList.toggle('is-hidden', state !== 'entry');
  elements.guide.hidden = state !== 'setup';
  elements.liveHud.hidden = state !== 'live';
  if (state !== 'live') elements.panel.hidden = true;
  elements.guide.classList.remove('is-leaving');
}

function updateObjectLabel() {
  const definition = OBJECT_BY_ID.get(controller.getSelectedId());
  if (!definition) return;
  elements.objectLabel.textContent = definition.shortLabel.toUpperCase();
  elements.panelObject.textContent = definition.label;
  document.documentElement.style.setProperty(
    '--object-accent',
    `#${definition.aura.toString(16).padStart(6, '0')}`,
  );
}

function setTrackingIndicator(count) {
  elements.trackingDot.classList.toggle('is-active', count > 0);
}

function applyCameraGeometry() {
  if (!elements.video.srcObject) return;
  applyCameraLayout(elements.video, app.mirror, elements.stage);
}

function updateAssetState({ id, status, error }) {
  app.assetStates.set(id, status);
  const loading = [...app.assetStates.values()].filter((value) => value === 'loading').length;
  const ready = [...app.assetStates.values()].filter((value) => value === 'ready').length;
  const failed = [...app.assetStates.values()].filter((value) => value === 'error').length;

  if (loading > 0 && app.state === 'entry') {
    setLoading(`Preparing ${ready + 1} of ${ready + loading + failed} artifacts`);
  } else {
    setLoading(null);
  }

  if (status === 'error') {
    showToast(`${OBJECT_BY_ID.get(id)?.label ?? id} could not be loaded: ${error ?? 'unknown error'}`);
  }
}

/**
 * The thumb tip is the contact anchor: the form rests where the thumb
 * touches it in the reference. A small palm blend only damps landmark jitter.
 */
function primaryAnchorPoint(landmarks) {
  return thumbContactAnchor(landmarks, INTERACTION.pointAnchorBlend ?? 0.85);
}

/**
 * Map one normalized camera-space point to the world anchor. This is the only
 * place mirroring, contain-fit cropping, perspective and hand depth are
 * applied, so video and WebGL always use the same transform.
 *
 * `clampToRegion=false` bypasses the display-region clamp. It exists for
 * measuring hand length: clamping would shorten a hand resting near the edge
 * of the region and silently shrink every object with it.
 */
function interactionPointToWorld(point, depth = 0, clampToRegion = true) {
  const region = INTERACTION.handRegion;
  const displayX = app.mirror ? 1 - point.x : point.x;
  const clampedX = clampToRegion
    ? THREE.MathUtils.clamp(displayX, region.minX, region.maxX)
    : displayX;
  const clampedY = clampToRegion
    ? THREE.MathUtils.clamp(point.y, region.minY, region.maxY)
    : point.y;
  const rawX = app.mirror ? 1 - clampedX : clampedX;
  const screen = normalizedToViewport({ x: rawX, y: clampedY }, elements.video, app.mirror);
  // MediaPipe landmark z is relative to the wrist: smaller is closer to the
  // camera. Negative world z brings the form nearer, so perspective makes it
  // slightly larger as the hand moves toward the lens.
  const worldZ = THREE.MathUtils.clamp(
    depth * (SETTINGS.anchorDepthScale ?? 2.4),
    -0.6,
    0.6,
  );
  return scene.screenToWorld(screen.x, screen.y, worldZ);
}

function selectObject(id) {
  if (!controller.select(id)) return;
  updateObjectLabel();
  showHint(`${OBJECT_BY_ID.get(id)?.shortLabel ?? id} selected`, `selected-${id}`, 1700);
}

function selectAdjacent(direction) {
  selectObject(nextObjectId(controller.getSelectedId(), direction));
}

function trackFeedback(snapshot) {
  const count = snapshot.trackingCount;
  app.trackingCount = count;
  setTrackingIndicator(count);

  if (count > 0 && app.lastTrackingCount === 0) {
    showHint(count === 1 ? 'Hand detected' : 'Both hands in view', 'hands-found', 1900);
  } else if (count === 0 && app.lastTrackingCount > 0) {
    showHint('Tracking lost — hold still', 'tracking-lost', 2200);
  }
  app.lastTrackingCount = count;
}

function applyGestureSnapshot(snapshot) {
  trackFeedback(snapshot);
  latestSnapshot = snapshot;

  const primary = snapshot.primary;
  if (primary) {
    // Everything up to the world transform stays in normalized camera space.
    const point = primaryAnchorPoint(primary.landmarks);
    const filterTime = primary.frameTimestampMs ?? performance.now();
    const filtered = palmFilter.filter(point, filterTime);
    const predicted = palmFilter.predict(
      SETTINGS.anchorPredictMs ?? 25,
      SETTINGS.anchorMaxPredictNorm ?? 0.03,
    ) ?? filtered;
    const mix = 0.65;
    const offset = INTERACTION.pointAnchorOffset ?? { displayX: 0, y: -0.075 };
    const anchorPoint = {
      x: THREE.MathUtils.lerp(filtered.x, predicted.x, mix) +
        (app.mirror ? -(offset.displayX ?? 0) : (offset.displayX ?? 0)),
      y: THREE.MathUtils.lerp(filtered.y, predicted.y, mix) + (offset.y ?? 0),
      z: point.z ?? 0,
    };
    // Pinch candidate: fingertip distance already at/below the vanish
    // contact ratio. Freeze anchor + spatial inputs from this frame so the
    // closing fingers cannot drag/resize the cube before contact confirms.
    const pinchCandidate = ((primary.metrics?.pinchRatio2D ?? primary.metrics?.pinchRatio) ?? 1) <= (SETTINGS.pinchVanishContactRatio ?? 0.24)
      || controller.pinchFrozen;
    pinchCandidateActive = pinchCandidate;
    if (!pinchCandidate) targetAnchor.copy(interactionPointToWorld(anchorPoint, anchorPoint.z));
    primaryVisible = true;
    handSampleReceivedAt = performance.now();

    // Hand-relative spatial inputs, all measured from the same landmark set.
    const metrics = handMetrics(primary.landmarks);
    if (metrics && !pinchCandidate) {
      spatial.metrics = metrics;
      // Opportunistic calibration: if the flow already left CAMERA_IDLE but
      // no baseline was captured yet (hand appeared after activation), take
      // it now rather than waiting for the next state change.
      if (!spatial.calibrated && flow.state !== FLOW_STATES.CAMERA_IDLE) {
        calibrateSpatialBaseline(metrics);
      }
      // Live hand length in world units, projected WITHOUT the display-region
      // clamp so a hand near the region edge is not measured short.
      const length = handLengthWorld(primary.landmarks, (point) =>
        interactionPointToWorld(point, point.z ?? 0, false));
      if (length) spatial.handLengthWorld = length;
    }
    if (!pinchCandidate) spatial.orientation = handOrientation(primary.landmarks, {
      mirror: app.mirror,
      yawLimit: HAND_SCALE.orientationYawLimit,
      pitchLimit: HAND_SCALE.orientationPitchLimit,
      rollLimit: HAND_SCALE.orientationRollLimit,
    });
  } else {
    primaryVisible = false;
    pinchCandidateActive = false;
  }

  if (app.state === 'live' && !app.previewMode) {
    const pointPose = Boolean(primary && primary.confirmedPose === 'point');
    flow.notePrimary(Boolean(primary), pointPose, performance.now());
    // Exit is read ONLY from the viewer-left primary pose. A curled primary
    // can be classified as a pinch/neutral by the general classifier, so the
    // exit test uses fist geometry directly; the L pose is explicitly excluded.
    // The viewer-right fist is emitted as a controlEvent below and still means
    // "next object", never "close the space".
    const primaryCurl = Boolean(primary && !pointPose && (
      primary.confirmedPose === 'fist' || (
        (primary.metrics?.extendedCount ?? 4) <= (SETTINGS.exitExtendedMax ?? 0) &&
        (primary.metrics?.extensionScore ?? 1) <= (SETTINGS.fistExtensionScoreMax ?? 0.35)
      )
    ));
    flow.notePrimaryExit(primaryCurl, performance.now());
  }

  pinchActive = Boolean(snapshot.pinchActive && snapshot.pinchPoint);
  if (pinchActive) {
    const pinchScreen = normalizedToViewport(snapshot.pinchPoint, elements.video, app.mirror);
    pinchWorld.copy(scene.screenToWorld(pinchScreen.x, pinchScreen.y, 0));
  }

  // Pinch-to-vanish (primary hand): contact hides the intact form at once;
  // the first separation frame releases its cached-surface particles. The
  // detector latched these events, so each fires exactly once per pinch.
  if (snapshot.pinchEvent === 'pinch-contact') {
    if (controller.vanishForPinch()) {
      showHint('Vanished — pull thumb and index apart', 'pinch-vanish', 2000);
    } else if (!controller.pinchVanishActive) {
      // Rejected contact (no active form to vanish): re-arm immediately so
      // the detector never latches for a non-event.
      gestures.rearmPinchInteraction();
    }
  }
  if (snapshot.pinchEvent === 'pinch-separating') {
    const pinchMeta = {
      frameTimestampMs: snapshot.primary?.frameTimestampMs ?? performance.now(),
      detectionTimestampMs: performance.now(),
      inferenceCompletedAtMs: performance.now(),
      eventAcceptedAtMs: performance.now(),
    };
    if (controller.beginPinchDissolve(pinchMeta)) {
      latencyTracker.gestureDetectedAt = pinchMeta.frameTimestampMs;
      latencyTracker.pendingEvent = { type: 'pinch-dissolve', gestureAtMs: pinchMeta.frameTimestampMs };
      showHint('Dissolving…', 'pinch-dissolve', 2000);
    } else if (!controller.pinchVanishActive) {
      gestures.rearmPinchInteraction();
    }
  }
  if (controller.pinchVanishActive && snapshot.pinchRatio !== null && snapshot.pinchRatio !== undefined) {
    controller.setPinchDissolveProgress(snapshot.pinchRatio);
  }

  // TRACKING_LOST, activation and initial materialization never infer a
  // transformation gesture from any hand.
  if (app.state !== 'live' || !flow.gesturesLive || !snapshot.controlEvent) return;

  const meta = snapshot.controlEventMeta ?? {};
  const gestureAtMs = meta.frameTimestampMs ?? meta.detectionTimestampMs ?? performance.now();
  latencyTracker.gestureDetectedAt = gestureAtMs;
  latencyTracker.lastEventMeta = meta;

  if (snapshot.controlEvent === 'dissolve') {
    const pinchBusy = controller.pinchVanishActive || snapshot.pinchInteractionState === 'pinched';
    const accepted = !pinchBusy && controller.startDisintegration({ eventMeta: meta });
    if (accepted) {
      latencyTracker.pendingEvent = { type: 'dissolve', gestureAtMs };
    }
    showHint(
      accepted ? 'Dissolving...' : 'Transition in progress',
      accepted ? 'dissolve' : 'transition-busy',
      accepted ? 2200 : 1600,
    );
  } else if (snapshot.controlEvent === 'materialize') {
    // A fist seen mid-dissolve must queue, not be discarded. Compute the
    // incoming id BEFORE the switch, or the hint names the following form.
    const nextId = nextObjectId(controller.getSelectedId(), 1);
    const accepted = controller.requestMaterialization(1, meta);
    if (accepted) {
      latencyTracker.pendingEvent = { type: 'materialize', gestureAtMs };
      latencyTracker.pendingCompleteAt = gestureAtMs;
    }
    updateObjectLabel();
    showHint(
      accepted ? `Materializing ${OBJECT_BY_ID.get(nextId)?.shortLabel ?? 'the next form'}` : 'Transition in progress',
      accepted ? `materialize-${nextId}` : 'transition-busy',
      accepted ? 2400 : 1600,
    );
  }
}

function withTimeout(promise, timeoutMs, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      window.setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]);
}

async function refreshCameraDevices() {
  const devices = await listCameras();
  elements.cameraSelect.replaceChildren();
  const defaultOption = new Option('Default camera', '');
  elements.cameraSelect.add(defaultOption);
  for (const device of devices) {
    elements.cameraSelect.add(new Option(device.label, device.deviceId));
  }
  if (app.selectedDeviceId && devices.some((device) => device.deviceId === app.selectedDeviceId)) {
    elements.cameraSelect.value = app.selectedDeviceId;
  }
  return devices;
}

function stopVideoFrameLoop() {
  if (app.videoFrameCallbackId !== null && elements.video.cancelVideoFrameCallback) {
    elements.video.cancelVideoFrameCallback(app.videoFrameCallbackId);
  }
  app.videoFrameCallbackId = null;
  app.usesVideoFrameCallback = false;
}

function startVideoFrameLoop() {
  stopVideoFrameLoop();
  if (typeof elements.video.requestVideoFrameCallback !== 'function') return;
  app.usesVideoFrameCallback = true;
  // The callback runs for every presented video frame. `now` is the inference
  // timestamp; `metadata.mediaTime` identifies the actual frame so a repeated
  // callback for the same frame can never be inferred twice.
  const onFrame = (now, metadata) => {
    app.cameraFrames += 1;
    detectHands(now, Number.isFinite(metadata?.mediaTime) ? metadata.mediaTime : null);
    app.videoFrameCallbackId = elements.video.requestVideoFrameCallback(onFrame);
  };
  app.videoFrameCallbackId = elements.video.requestVideoFrameCallback(onFrame);
}

async function openCamera() {
  elements.startButton.disabled = true;
  elements.startButton.querySelector('span').textContent = 'Opening camera…';
  setLoading('Requesting camera');

  app.cameraHandle = await withTimeout(
    startCamera(elements.video, { deviceId: app.selectedDeviceId || null }),
    45000,
    'The camera did not respond within 45 seconds.',
  );
  // Report the mode the device actually granted (never an assumed one).
  const cameraInfo = getCameraInfo(app.cameraHandle, elements.video, app.mirror);
  console.info(
    `[ARCANE] camera granted ${cameraInfo.width}x${cameraInfo.height} @ ${cameraInfo.frameRate ?? '?'}fps (${cameraInfo.label ?? 'unnamed device'})`,
  );
  applyCameraGeometry();
  setLoading('Loading hand tracker');
  await withTimeout(
    tracker.initialize(),
    35000,
    'The hand tracker did not initialize within 35 seconds.',
  );

  app.trackerReady = true;
  app.experienceStarted = true;
  app.previewMode = false;
  app.calibrated = false;
  elements.startButton.querySelector('span').textContent = 'Enter Experience';
  elements.startButton.disabled = false;
  setLoading(null);
  refreshCameraDevices().catch(() => {});
}

async function beginCameraExperience() {
  try {
    await openCamera();
    // Camera permission is the only entry action. Activation itself is the
    // primary L-shaped gesture, never an extra button.
    setAppState('live');
    flow.reset();
    startVideoFrameLoop();
    showHint('Make an L shape with your viewer-left hand to begin', 'activation-prompt', 5200);
  } catch (error) {
    console.error(error);
    app.cameraHandle?.stop();
    app.cameraHandle = null;
    elements.startButton.disabled = false;
    elements.startButton.querySelector('span').textContent = 'Enter Experience';
    setLoading(null);
    showToast(error?.message ?? 'The camera experience could not start.');
  }
}

/**
 * Kept for QA compatibility. The reference flow no longer requires a
 * calibration click: the L-shaped primary gesture activates the space.
 */
function calibrate() {
  if (app.state !== 'setup' && app.state !== 'live') return;
  app.calibrated = true;
  elements.guide.hidden = true;
  elements.guide.classList.remove('is-leaving');
  setAppState('live');
  showHint('Viewer-left hand: L shape to hold. Viewer-right hand: open or close to transform.', 'intro', 4800);
}

function beginPreview() {
  stopCamera();
  app.experienceStarted = true;
  app.previewMode = true;
  app.calibrated = true;
  setAppState('live');
  flow.enterPreview();

  const point = INTERACTION.previewPoint;
  const world = scene.screenToWorld(point.x * window.innerWidth, point.y * window.innerHeight, 0);
  targetAnchor.copy(world);
  primaryAnchor.copy(world);
  previousPrimaryAnchor.copy(world);
  primaryVisible = true;
  // Preview has no hand: fall back to the default hand length and unit
  // span/depth factors instead of a stale camera-session baseline.
  spatial.metrics = null;
  resetSpatialBaseline();
  spatial.handLengthWorld = HAND_SCALE.defaultHandLengthWorld;
  controller.setPose(primaryAnchor, { yaw: 0, pitch: 0, roll: 0 });
  controller.setSpatial({
    handLengthWorld: spatial.handLengthWorld,
    spanFactor: 1,
    depthFactor: 1,
  });
  controller.setAttached(true);
  updateObjectLabel();
  showHint('Preview mode — ← / → navigate, H for controls', 'preview-intro', 4200);
}

function stopCamera() {
  app.cameraHandle?.stop();
  app.cameraHandle = null;
  stopVideoFrameLoop();
  app.repeatedMediaFrames = 0;
  app.lastMediaTime = -1;
  app.lastDetectionTime = -Infinity;
  app.detectStats = { calls: 0, busy: 0, rate: 0, media: 0, ready: 0, nulls: 0, errors: 0 };
}

function exitExperience() {
  stopCamera();
  app.experienceStarted = false;
  app.previewMode = false;
  app.calibrated = false;
  app.trackerReady = false;
  primaryVisible = false;
  previousPrimaryVisible = false;
  spatial.metrics = null;
  resetSpatialBaseline();
  spatial.handLengthWorld = HAND_SCALE.defaultHandLengthWorld;
  app.trackingCount = 0;
  app.lastTrackingCount = 0;
  setTrackingIndicator(0);
  setAppState('entry');
  flow.reset();
  controller.setAttached(false);
  scene.setCuboidTarget(primaryAnchor, false);
  elements.panel.hidden = true;
  setLoading(null);
}

async function resetCamera() {
  if (!app.experienceStarted) {
    await beginCameraExperience();
    return;
  }
  setLoading('Resetting camera');
  stopCamera();
  try {
    await openCamera();
    setAppState('live');
    flow.reset();
    startVideoFrameLoop();
    showHint('Camera reset — make the L shape again to begin.', 'camera-reset', 3200);
  } catch (error) {
    console.error(error);
    app.cameraHandle?.stop();
    app.cameraHandle = null;
    setLoading(null);
    showToast(error?.message ?? 'The camera could not be reset.');
  }
}

function toggleMirror() {
  app.mirror = !app.mirror;
  gestures.setMirror(app.mirror);
  applyCameraGeometry();
  elements.mirrorToggle.setAttribute('aria-checked', String(app.mirror));
  elements.mirrorToggle.textContent = app.mirror ? 'On' : 'Off';
  showHint(app.mirror ? 'Camera mirrored' : 'Camera unmirrored', 'mirror', 1600);
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (error) {
    showToast(`Fullscreen could not be changed: ${error?.message ?? 'unknown error'}`);
  }
}

function togglePanel(force) {
  const shouldOpen = force ?? elements.panel.hidden;
  elements.panel.hidden = !shouldOpen;
  elements.panel.classList.toggle('is-closing', !shouldOpen);
  if (shouldOpen) {
    updateObjectLabel();
    refreshCameraDevices().catch(() => {});
  }
}

function handleKeyboard(event) {
  const key = event.key.toLowerCase();

  if (event.key === 'Escape') {
    if (!elements.panel.hidden) {
      togglePanel(false);
      event.preventDefault();
      return;
    }
    if (document.fullscreenElement) return;
    if (app.state === 'live' || app.state === 'setup') {
      exitExperience();
      event.preventDefault();
    }
    return;
  }

  if (key === 'h' && app.experienceStarted) {
    togglePanel();
    event.preventDefault();
    return;
  }
  if (key === 'f') {
    toggleFullscreen();
    event.preventDefault();
    return;
  }
  if (!app.experienceStarted) return;

  const target = event.target;
  if (target instanceof HTMLSelectElement || target instanceof HTMLInputElement) return;

  if (event.key === 'ArrowRight') {
    event.preventDefault();
    controller.advance(1);
    updateObjectLabel();
    showHint('Advancing the field…', 'keyboard-next', 1800);
    return;
  }
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    controller.advance(-1);
    updateObjectLabel();
    showHint('Reversing the field…', 'keyboard-prev', 1800);
    return;
  }
  if (event.code === 'Space') {
    event.preventDefault();
    controller.setAttached(!controller.attached);
    return;
  }
  if (['1', '2', '3', '4'].includes(key)) {
    const definition = [...OBJECT_BY_ID.values()][Number(key) - 1];
    if (definition) selectObject(definition.id);
    return;
  }
  if (key === '+' || key === '=') controller.setScale(controller.userScale + 0.1);
  if (key === '-' || key === '_') controller.setScale(controller.userScale - 0.1);
}

function detectHands(timestampMs, mediaTime = null) {
  if (!app.trackerReady || !app.experienceStarted || app.previewMode) return;
  const stats = app.detectStats;
  stats.calls += 1;
  // No competing inference call and no queue of stale frames: if a result is
  // still being produced, the newest video frame simply replaces it.
  if (app.detecting || tracker.inFlight) {
    stats.busy += 1;
    return;
  }
  const minInterval = 1000 / (SETTINGS.targetFps ?? 30);
  if (timestampMs - app.lastDetectionTime < minInterval - 2) {
    stats.rate += 1;
    return;
  }
  if (mediaTime !== null && mediaTime === app.lastMediaTime) {
    // Duplicate callback for the same video frame: normally skip it. But some
    // cameras freeze metadata.mediaTime entirely while still presenting new
    // frames — after two repeats the frame clock is treated as unreliable and
    // detection continues on the rVFC timestamp instead of stalling forever.
    app.repeatedMediaFrames += 1;
    if (app.repeatedMediaFrames <= 2) {
      stats.media += 1;
      return;
    }
  } else {
    app.repeatedMediaFrames = 0;
  }
  if (elements.video.readyState < 2) {
    stats.ready += 1;
    return;
  }

  app.detecting = true;
  app.lastDetectionTime = timestampMs;
  if (mediaTime !== null) app.lastMediaTime = mediaTime;
  try {
    const result = tracker.detect(elements.video, timestampMs);
    if (!result) {
      stats.nulls += 1;
      return;
    }
    app.latestResultTimestampMs = result.frameTimestampMs ?? timestampMs;
    app.inferenceMs = result.inferenceDurationMs ?? tracker.lastInferenceMs;
    app.inferenceFrames += 1;
    applyGestureSnapshot(gestures.process(result, timestampMs));
  } catch (error) {
    stats.errors += 1;
    console.error('Hand detection failed.', error);
    showHint('Tracking interrupted — retrying', 'tracking-error', 1800);
  } finally {
    app.detecting = false;
  }
}

function updatePerformance(timestampMs) {
  const windowMs = timestampMs - app.perfWindowStart;
  if (windowMs < 1000) return;
  app.cameraFps = +(app.cameraFrames * 1000 / windowMs).toFixed(1);
  app.renderFps = +(app.renderFrames * 1000 / windowMs).toFixed(1);
  app.inferenceFps = +(app.inferenceFrames * 1000 / windowMs).toFixed(1);
  app.perfWindowStart = timestampMs;
  app.cameraFrames = 0;
  app.renderFrames = 0;
  app.inferenceFrames = 0;
  app.latestResultAgeMs = app.latestResultTimestampMs === null
    ? null
    : +(performance.now() - app.latestResultTimestampMs).toFixed(1);
}

function animate(timestampMs) {
  requestAnimationFrame(animate);
  const rawDelta = (timestampMs - app.lastFrameTime) / 1000;
  app.lastFrameTime = timestampMs;
  // Wall-clock delta drives rotation and transition phases. Only pathological
  // stalls (tab restore) are bounded; low-FPS frames advance in real time.
  const delta = Number.isFinite(rawDelta) && rawDelta > 0 ? Math.min(rawDelta, 3) : 1 / 60;
  app.elapsed += delta;
  app.renderFrames += 1;
  updatePerformance(timestampMs);

  const transition = controller.getTransitionState();
  flow.update(timestampMs);
  flow.syncTransition(transition.phase, timestampMs);
  if (
    app.deactivationStartedAt !== null &&
    timestampMs - app.deactivationStartedAt >=
      (flow.settings.exitFadeMs ?? SETTINGS.exitFadeMs ?? 700)
  ) {
    flow.completeDeactivation(timestampMs);
  }

  quality.update(rawDelta > 0 ? 1 / rawDelta : 60, timestampMs);
  if (!app.usesVideoFrameCallback) detectHands(timestampMs);

  // The spatial environment stays alive through brief tracking loss, every
  // transformation and the exit fade. Only the completed exit or a sustained
  // absence returns to camera idle.
  const visible = flow.environmentVisible && app.state === 'live';
  const deactivating = flow.state === FLOW_STATES.DEACTIVATING;
  if (primaryVisible && !previousPrimaryVisible) primaryAnchor.copy(targetAnchor);

  // Short render-side catch-up. Prediction was already folded into the target
  // in normalized space; this only closes the remaining frame-time gap.
  const anchorBlend = 1 - Math.exp(-INTERACTION.anchorLambda * delta);
  primaryAnchor.lerp(targetAnchor, anchorBlend);

  if (visible && delta > 0) {
    handVelocityVector.subVectors(primaryAnchor, previousPrimaryAnchor).divideScalar(delta);
    if (handVelocityVector.length() > 12) handVelocityVector.setLength(12);
  } else {
    handVelocityVector.set(0, 0, 0);
  }
  const speedTarget = visible ? Math.min(handVelocityVector.length(), 12) : 0;
  handSpeed = THREE.MathUtils.lerp(handSpeed, speedTarget, 1 - Math.exp(-6 * delta));
  previousPrimaryAnchor.copy(primaryAnchor);
  previousPrimaryVisible = primaryVisible;

  const pinchFrozen = controller.pinchFrozen;
  // Continuous span/depth scale factors around the activation baselines.
  // Frozen during pinch-to-vanish: the same fingertip motion must not be
  // read as both span scaling and the pinch interaction.
  if (!pinchFrozen && spatial.metrics && spatial.calibrated) {
    spatial.spanFactor = spanScaleFactor(
      spatial.metrics.span,
      spatial.baselineSpan,
      {
        deadband: HAND_SCALE.spanDeadband,
        gain: HAND_SCALE.spanGain,
        min: HAND_SCALE.spanFactorMin,
        max: HAND_SCALE.spanFactorMax,
      },
    );
    spatial.depthFactor = depthScaleFactor(
      spatial.metrics.apparentSize,
      spatial.baselineApparent,
      {
        gain: HAND_SCALE.depthGain,
        min: HAND_SCALE.depthFactorMin,
        max: HAND_SCALE.depthFactorMax,
      },
    );
  }
  if (!pinchFrozen) spatial.scaleFactor = combinedScaleFactor(spatial.spanFactor, spatial.depthFactor, {
    min: HAND_SCALE.scaleFactorMin,
    max: HAND_SCALE.scaleFactorMax,
  });
  if (!pinchFrozen) controller.setSpatial({
    handLengthWorld: spatial.handLengthWorld,
    spanFactor: spatial.spanFactor,
    depthFactor: spatial.depthFactor,
  });

  // Hand-derived orientation plus restrained velocity banking: a fast
  // lateral move leans the form, then it settles. Both stay inside the
  // HAND_SCALE roll budget — there is no turntable anywhere.
  const orientation = {
    yaw: spatial.orientation.yaw,
    pitch: spatial.orientation.pitch,
    roll: THREE.MathUtils.clamp(
      spatial.orientation.roll + handVelocityVector.x * HAND_SCALE.bankGain,
      -HAND_SCALE.bankLimit,
      HAND_SCALE.bankLimit,
    ),
  };
  if (!pinchFrozen) controller.setPose(primaryAnchor, orientation);
  controller.setAttached(visible);
  controller.update(delta, app.elapsed, delta);
  const renderedPhase = controller.transition.phase;
  scene.setBloomAllowed(
    renderedPhase === TRANSITION_PHASES.ACTIVE || renderedPhase === TRANSITION_PHASES.IDLE,
  );

  // The interaction volume is a fixed multiple of the live hand length, so
  // it tracks the viewer and stays stable while the object beneath it
  // changes. Its centre sits up-right of the thumb contact.
  const dims = cuboidDims(spatial.handLengthWorld, {
    widthMul: HAND_SCALE.cuboidWidthMul,
    heightMul: HAND_SCALE.cuboidHeightMul,
    depthMul: HAND_SCALE.cuboidDepthMul,
  });
  const cuboidOffset = HAND_SCALE.cuboidCenterOffset;
  cuboidAnchor.set(
    primaryAnchor.x + cuboidOffset.x * spatial.handLengthWorld,
    primaryAnchor.y + cuboidOffset.y * spatial.handLengthWorld,
    primaryAnchor.z + cuboidOffset.z * spatial.handLengthWorld,
  );
  // During exit the same cuboid keeps its last anchor and dimensions while
  // its reveal damps down; it is never recreated or snapped to the centre.
  if (!pinchFrozen) scene.setCuboidTarget(cuboidAnchor, visible && !deactivating, dims);

  const phase = controller.getTransitionState().phase;
  if (phase !== lastPhase) {
    if (phase === TRANSITION_PHASES.ACTIVE) {
      // Successful materialization completed: pinch detector re-arms for
      // the next cycle (this comparison must use the constant - phase
      // values are lowercase, so a literal 'ACTIVE' never matched and the
      // detector stayed latched in 'separating' after the first cycle).
      gestures.rearmPinchInteraction();
      updateObjectLabel();
      showHint(`${OBJECT_BY_ID.get(controller.getSelectedId())?.shortLabel ?? 'Form'} ready`, 'object-ready', 1700);
    }
    lastPhase = phase;
  }

  const selected = controller.selectedItem;
  const selectedDefinition = OBJECT_BY_ID.get(controller.getSelectedId());
  scene.setInteraction({
    visible: visible && !deactivating,
    handPosition: primaryAnchor,
    handVelocity: handSpeed,
    handVelocityVector,
    // No ambient pinch concentration/ripple once fingertips reach pinch-
    // candidate range: the interaction owns the gesture from here.
    pinchActive: pinchActive && !pinchCandidateActive,
    pinchPoint: pinchActive ? pinchWorld : null,
    pinchInteractionActive: controller.pinchVanishActive,
    objectPosition: selected?.anchor.position ?? null,
    personality: controller.getSelectedId(),
  });
  scene.update(app.elapsed, delta, selectedDefinition?.particle, {
    energy: transition.energy,
    beat: selected?.animationController.beat ?? 0,
  });
  scene.render();

  // Resolve latencies on the FIRST rendered frame that actually shows the
  // response. Measuring at event dispatch would always report ~0 ms.
  if (latencyTracker.pendingEvent) {
    const pending = latencyTracker.pendingEvent;
    const responded = pending.type === 'dissolve'
      ? phase === TRANSITION_PHASES.DISSOLVING
      : phase === TRANSITION_PHASES.MATERIALIZING;
    if (responded) {
      latencyTracker.firstResponseMs = Math.max(0, timestampMs - pending.gestureAtMs);
      latencyTracker.lastFirstResponseMs = latencyTracker.firstResponseMs;
      latencyTracker.pendingEvent = null;
    }
  }
  if (handSampleReceivedAt !== null) {
    latencyTracker.handObjectMs = Math.max(0, timestampMs - handSampleReceivedAt);
    latencyTracker.lastHandObjectMs = latencyTracker.handObjectMs;
    handSampleReceivedAt = null;
  }
  if (latencyTracker.pendingCompleteAt !== null && phase === TRANSITION_PHASES.ACTIVE) {
    latencyTracker.transitionCompleteMs = Math.max(0, timestampMs - latencyTracker.pendingCompleteAt);
    latencyTracker.lastTransitionCompleteMs = latencyTracker.transitionCompleteMs;
    latencyTracker.pendingCompleteAt = null;
  }

  // Diagnostics overlay (hidden unless ?diagnostics=1)
  if (app.diagnosticsVisible) {
    renderDiagnostics(timestampMs, transition);
    drawPinchDebug();
  } else if (pinchDebugCanvas) {
    pinchDebugCanvas.style.display = 'none';
  }
}

let pinchDebugCanvas = null;
let pinchDebugCtx = null;

/**
 * Pinch debug overlay (?diagnostics=1): markers on thumb tip (4) and index
 * tip (8) over the mirrored feed, the connecting line, and the live
 * aspect-corrected measurements. Drawn every frame (cheap 2D), while the
 * text panel refreshes at 10 Hz.
 */
function drawPinchDebug() {
  if (!pinchDebugCanvas) {
    pinchDebugCanvas = document.createElement('canvas');
    pinchDebugCanvas.id = 'pinch-debug-overlay';
    pinchDebugCanvas.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:9999;';
    pinchDebugCtx = pinchDebugCanvas.getContext('2d');
    document.body.appendChild(pinchDebugCanvas);
  }
  const canvas = pinchDebugCanvas;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
  }
  canvas.style.display = 'block';
  const ctx = pinchDebugCtx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const primary = latestSnapshot?.primary;
  if (!primary?.landmarks) return;
  const thumb = primary.landmarks[4];
  const index = primary.landmarks[8];
  if (!thumb || !index) return;
  const tp = normalizedToViewport(thumb, elements.video, app.mirror);
  const ip = normalizedToViewport(index, elements.video, app.mirror);
  const state = latestSnapshot.pinchInteractionState ?? 'ready';
  const lineColor = state === 'pinched' ? '#ff5470' : state === 'separating' ? '#7dff6a' : '#8ffcff';
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 2.5;
  ctx.beginPath(); ctx.moveTo(tp.x, tp.y); ctx.lineTo(ip.x, ip.y); ctx.stroke();
  const marker = (pt, color, label) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(pt.x, pt.y, 11, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(pt.x - 16, pt.y); ctx.lineTo(pt.x + 16, pt.y);
    ctx.moveTo(pt.x, pt.y - 16); ctx.lineTo(pt.x, pt.y + 16); ctx.stroke();
    ctx.fillStyle = color;
    ctx.font = 'bold 13px ui-monospace, Menlo, monospace';
    ctx.fillText(label, pt.x + 18, pt.y - 14);
  };
  marker(tp, '#22d3ee', '4 THUMB');
  marker(ip, '#fb923c', '8 INDEX');
  const dist = latestSnapshot.pinchDistancePx;
  const palm = latestSnapshot.palmWidthPx;
  const ratio = latestSnapshot.pinchRatio;
  ctx.fillStyle = lineColor;
  ctx.font = 'bold 14px ui-monospace, Menlo, monospace';
  const label = `${state.toUpperCase()}  dist=${dist != null ? `${Math.round(dist)}px` : '?'} palm=${palm != null ? `${Math.round(palm)}px` : '?'} ratio=${ratio != null ? ratio.toFixed(3) : '?'} (contact<=${SETTINGS.pinchVanishContactRatio} release>=${SETTINGS.pinchVanishReleaseRatio})`;
  ctx.fillText(label, (tp.x + ip.x) / 2 + 16, (tp.y + ip.y) / 2 - 18);
}

function renderDiagnostics(timestampMs, transition) {
  let element = document.getElementById('diagnostics-overlay');
  if (!element) {
    element = document.createElement('div');
    element.id = 'diagnostics-overlay';
    element.style.cssText = `
      position: fixed;
      top: 10px;
      right: 10px;
      max-width: 420px;
      background: rgba(4, 10, 16, 0.82);
      color: #8ffcff;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      line-height: 1.45;
      white-space: pre;
      padding: 10px 12px;
      border: 1px solid rgba(120, 240, 255, 0.35);
      border-radius: 6px;
      z-index: 10000;
      pointer-events: none;
    `;
    document.body.appendChild(element);
  }
  // Refresh at ~10 Hz; reading the DOM every render would distort FPS.
  if (timestampMs - (app.lastDiagnosticsAt ?? -Infinity) < 100) return;
  app.lastDiagnosticsAt = timestampMs;
  element.textContent = formatDiagnostics(transition);
}

function formatDiagnostics(transition) {
  const snapshot = latestSnapshot;
  const primary = snapshot?.primary;
  const control = snapshot?.control;
  const event = latencyTracker.lastEventMeta;
  const fmt = (value) => Number.isFinite(value) && value >= 0 ? `${value.toFixed(0)}ms` : '—';
  const flowState = flow.getState();
  const lines = [
    'ARCANE · LIVE DIAGNOSTICS',
    `flow       : ${flowState.state}${flowState.trackingLost ? ' (holding)' : ''}`,
    `object     : ${controller.getSelectedId()}`,
    `phase      : ${transition.phase} (${(transition.progress * 100).toFixed(0)}%)`,
    `hands      : primary=${primary ? 'YES' : 'NO'} control=${control ? 'YES' : 'NO'} count=${app.trackingCount}`,
    `pinch      : state=${(snapshot?.pinchInteractionState ?? 'ready').toUpperCase()} id=${snapshot?.primaryId ?? '—'}`
      + ` dist=${snapshot?.pinchDistancePx != null ? `${Math.round(snapshot.pinchDistancePx)}px` : '—'}`
      + ` palm=${snapshot?.palmWidthPx != null ? `${Math.round(snapshot.palmWidthPx)}px` : '—'}`
      + ` ratio=${snapshot?.pinchRatio != null ? snapshot.pinchRatio.toFixed(3) : '—'}`
      + ` (contact<=${SETTINGS.pinchVanishContactRatio} release>=${SETTINGS.pinchVanishReleaseRatio})`,
    `gestures   : ${flowState.gesturesLive ? 'LIVE' : 'suspended'}`,
  ];
  if (primary) {
    const metrics = spatial.metrics;
    const tips = metrics
      ? `thumb=${metrics.thumbTip.x.toFixed(2)},${metrics.thumbTip.y.toFixed(2)} `
        + `index=${metrics.indexTip.x.toFixed(2)},${metrics.indexTip.y.toFixed(2)}`
      : '';
    lines.push(`contact    : thumb world=${primaryAnchor.x.toFixed(2)},${primaryAnchor.y.toFixed(2)},${primaryAnchor.z.toFixed(2)} ${tips}`);
    if (metrics) {
      lines.push(
        `span/palm  : span=${metrics.span.toFixed(3)}`
        + ` base=${spatial.baselineSpan !== null ? spatial.baselineSpan.toFixed(3) : '—'}`
        + ` palm=${metrics.palmWidth.toFixed(3)}`
        + ` apparent=${metrics.apparentSize.toFixed(3)}`
        + ` base=${spatial.baselineApparent !== null ? spatial.baselineApparent.toFixed(3) : '—'}`,
      );
    }
    lines.push(
      `scale      : span=${spatial.spanFactor.toFixed(2)} depth=${spatial.depthFactor.toFixed(2)}`
      + ` combined=${spatial.scaleFactor.toFixed(2)}`
      + ` handLen=${spatial.handLengthWorld.toFixed(3)} calibrated=${spatial.calibrated ? 'yes' : 'no'}`,
    );
    lines.push(
      `orientation: yaw=${spatial.orientation.yaw.toFixed(2)} pitch=${spatial.orientation.pitch.toFixed(2)}`
      + ` roll=${spatial.orientation.roll.toFixed(2)}`,
    );
    lines.push(`pose       : ${primary.poseCandidate?.pose ?? 'neutral'} (${Number(primary.confidence ?? 0).toFixed(2)})`);
  }
  // Interaction volume and the selected form's measured world size.
  {
    const dims = cuboidDims(spatial.handLengthWorld, {
      widthMul: HAND_SCALE.cuboidWidthMul,
      heightMul: HAND_SCALE.cuboidHeightMul,
      depthMul: HAND_SCALE.cuboidDepthMul,
    });
    lines.push(
      `cuboid     : ${dims.width.toFixed(2)} × ${dims.height.toFixed(2)} × ${dims.depth.toFixed(2)}`,
    );
    const selected = controller.selectedItem;
    if (selected) {
      const box = new THREE.Box3().setFromObject(selected.anchor);
      const size = box.getSize(new THREE.Vector3());
      lines.push(
        `bbox       : ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)}`
        + ` scale=${selected.anchor.scale.x.toFixed(2)}`,
      );
    }
    lines.push(`lag        : sample=${app.latestResultAgeMs ?? '—'}ms handSpeed=${handSpeed.toFixed(2)}`);
  }
  // The activation line is always present so "no primary hand" and "primary
  // hand but geometry rejects the pose" are distinguishable at a glance.
  if (primary) {
    const activation = activationPose(primary.metrics, primary.pinching, SETTINGS);
    lines.push(`activation : ${activation.extended ? 'L' : 'no'} lat=${activation.lateral.toFixed(2)} sep=${activation.separation.toFixed(2)} conf=${activation.confidence.toFixed(2)}`);
  } else if (app.trackingCount > 0) {
    lines.push('activation : — (hands tracked, no primary role)');
  } else {
    lines.push('activation : — (no hands tracked)');
  }
  // Per-hand geometry: shows exactly why a visible hand is not activating.
  const trackedHands = snapshot?.hands ?? [];
  trackedHands.slice(0, 2).forEach((hand, index) => {
    const activation = activationPose(hand.metrics, hand.pinching, SETTINGS);
    const role = hand.id === snapshot?.primaryId ? 'primary'
      : hand.id === snapshot?.controlId ? 'control'
        : 'unassigned';
    const candidate = hand.poseCandidate ?? {};
    lines.push(
      `hand[${index}]   : ${hand.id} ${role} x=${Number(hand.displayX ?? 0).toFixed(2)} `
      + `pose=${candidate.pose ?? 'neutral'}(${candidate.frames ?? 0}f) `
      + `act=${activation.extended ? 'L' : 'no'} lat=${activation.lateral.toFixed(2)} sep=${activation.separation.toFixed(2)}`,
    );
  });
  if (control) {
    const candidate = control.poseCandidate ?? {};
    lines.push(`control    : ${candidate.pose ?? 'neutral'} conf=${Number(control.confidence ?? 0).toFixed(2)} frames=${candidate.frames ?? 0}`);
  }
  lines.push(`ambiguous  : ${snapshot?.roleAmbiguous ? 'YES' : 'no'}`);
  lines.push(`lastEvent  : ${event?.type ?? 'none'} (${event?.pose ?? '-'}, conf=${event ? Number(event.confidence).toFixed(2) : '-'})`);
  lines.push(`gesture→visible : ${fmt(latencyTracker.lastFirstResponseMs)}`);
  lines.push(`hand→object     : ${fmt(latencyTracker.lastHandObjectMs)}`);
  lines.push(`reconstruction  : ${fmt(latencyTracker.lastTransitionCompleteMs)}`);
  lines.push(`inference  : age=${app.latestResultAgeMs ?? '—'}ms fps=${app.inferenceFps} cost=${app.inferenceMs.toFixed(1)}ms`);
  const detect = app.detectStats;
  lines.push(`detect     : call=${detect.calls} rate=${detect.rate} media=${detect.media} busy=${detect.busy} ready=${detect.ready} null=${detect.nulls} err=${detect.errors}`);
  lines.push(`fps        : render=${app.renderFps} camera=${app.cameraFps}`);
  lines.push(`events     : missed=${snapshot?.missedCount ?? 0} duplicate=${snapshot?.duplicateCount ?? 0}`);
  return lines.join('\n');
}

elements.startButton.addEventListener('click', beginCameraExperience);
elements.previewButton.addEventListener('click', beginPreview);
elements.settingsButton.addEventListener('click', () => togglePanel(true));
elements.calibrateButton.addEventListener('click', calibrate);
elements.panelToggle.addEventListener('click', () => togglePanel());
elements.panelClose.addEventListener('click', () => togglePanel(false));
elements.returnButton.addEventListener('click', () => togglePanel(false));
elements.exitButton.addEventListener('click', exitExperience);
elements.cameraSelect.addEventListener('change', (event) => {
  app.selectedDeviceId = event.target.value;
  if (app.experienceStarted) resetCamera();
});
elements.refreshCameras.addEventListener('click', () => refreshCameraDevices().catch(() => {}));
elements.mirrorToggle.addEventListener('click', toggleMirror);
elements.resetCamera.addEventListener('click', resetCamera);
elements.fullscreenButton.addEventListener('click', toggleFullscreen);
elements.previousObject.addEventListener('click', () => {
  controller.advance(-1);
  updateObjectLabel();
});
elements.nextObject.addEventListener('click', () => {
  controller.advance(1);
  updateObjectLabel();
});
window.addEventListener('keydown', handleKeyboard);
window.addEventListener('resize', () => {
  scene.resize();
  applyCameraGeometry();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) app.lastFrameTime = performance.now();
});
window.addEventListener('beforeunload', () => {
  stopCamera();
  tracker.close();
  controller.dispose();
  scene.dispose();
});

const loadingPromise = controller.loadAll();
loadingPromise.then(async () => {
  await scene.compile();
  scene.warmup(controller.items.values());
  setLoading(null);
});

const searchParams = new URLSearchParams(window.location.search);
const requestedQuality = searchParams.get('quality');
if (requestedQuality && QUALITY_LEVELS[requestedQuality.toLowerCase()]) {
  quality.lock();
  quality.setLevel(requestedQuality, 'url override');
}

if (searchParams.has('demo')) {
  const requestedObject = searchParams.get('object');
  if (requestedObject && OBJECT_BY_ID.has(requestedObject)) selectObject(requestedObject);
  window.setTimeout(beginPreview, 0);
} else if (searchParams.has('autostart') || searchParams.has('autocalibrate')) {
  loadingPromise.then(async () => {
    await beginCameraExperience();
    if (searchParams.has('autocalibrate')) calibrate();
  });
}

window.__ARCANE__ = {
  THREE,
  scene,
  controller,
  gestures,
  tracker,
  quality,
  flow,
  FLOW_STATES,
  setQuality: (name) => {
    quality.lock();
    return quality.setLevel(name, 'manual');
  },
  selectObject,
  setAttached: (attached) => controller.setAttached(attached),
  calibrate,
  beginCameraExperience,
  beginPreview,
  exitExperience,
  togglePanel,
  showHint,
  /**
   * QA: run the REAL live pipeline (activation flow, measured hand length,
   * spatial calibration, exit handling) with injected landmarks instead of a
   * camera. Preview mode skips all of that, which is why preview-only probes
   * could not reproduce live-session defects.
   */
  beginSyntheticLive(dims = { width: 1280, height: 720 }) {
    beginPreview();
    app.previewMode = false;
    app.syntheticLiveDims = dims;
    app.calibrated = false;
    flow.preview = false;
    flow.reset();
    return flow.state;
  },
  injectHands(landmarksList, timestampMs = performance.now(), dims = null) {
    const frame = dims ?? app.syntheticLiveDims ?? {
      width: elements.video?.videoWidth || 1280,
      height: elements.video?.videoHeight || 720,
    };
    const result = {
      landmarks: landmarksList,
      handedness: landmarksList.map((_, index) => [
        { categoryName: index === 0 ? 'Left' : 'Right', score: 0.99 },
      ]),
      // Real frame dimensions: the pinch ratio is aspect-corrected, so a
      // 4:3 fallback would measure a different ratio than the live camera.
      imageWidth: frame.width,
      imageHeight: frame.height,
      frameTimestampMs: timestampMs,
      inferenceCompletedAtMs: performance.now(),
      inferenceDurationMs: 0,
    };
    const snapshot = gestures.process(result, timestampMs);
    applyGestureSnapshot(snapshot);
    return snapshot;
  },
  /** QA: place the preview anchor through the same normalized→world mapping. */
  previewAnchorAtNormalized(x, y, z = 0, orientation = null) {
    targetAnchor.copy(interactionPointToWorld({ x, y, z }, z));
    primaryAnchor.copy(targetAnchor);
    primaryVisible = true;
    if (orientation) {
      spatial.orientation.yaw = orientation.yaw ?? spatial.orientation.yaw;
      spatial.orientation.pitch = orientation.pitch ?? spatial.orientation.pitch;
      spatial.orientation.roll = orientation.roll ?? spatial.orientation.roll;
    }
    return { position: targetAnchor.toArray(), orientation: { ...spatial.orientation } };
  },
  /** QA/live diagnosis: exactly what is rendering, at what scale, and why. */
  debugScene() {
    const items = [];
    for (const [id, item] of controller.items) {
      items.push({
        id,
        opacity: +item.opacity.toFixed(3),
        targetOpacity: item.targetOpacity,
        anchorVisible: item.anchor.visible,
        fadeVisible: item.fadeRoot.visible,
        pinchVanished: Boolean(item.pinchVanished),
        scale: +item.anchor.scale.x.toFixed(3),
        floatScale: +item.floatRoot.scale.x.toFixed(3),
        position: item.anchor.position.toArray().map((v) => +v.toFixed(3)),
      });
    }
    const uniforms = controller.cloud.material.uniforms;
    return {
      phase: controller.transition.phase,
      progress: +controller.transition.progress.toFixed(3),
      frozen: controller.transition.frozen,
      selectedId: controller.selectedId,
      attached: controller.attached,
      handLengthWorld: spatial.handLengthWorld,
      pinchVanishActive: controller.pinchVanishActive,
      pinchDetector: { ...gestures.pinchInteraction },
      cloud: {
        visible: controller.cloud.points.visible,
        mode: controller.cloud.mode,
        cubeCenter: uniforms.uCubeCenter.value.toArray().map((v) => +v.toFixed(3)),
        cubeHalf: uniforms.uCubeHalf.value.toArray().map((v) => +v.toFixed(3)),
        parent: controller.cloud.points.parent?.name ?? null,
        worldScale: controller.cloud.points.getWorldScale(new THREE.Vector3()).toArray().map((v) => +v.toFixed(3)),
      },
      items,
    };
  },
  getPerformance() {
    return {
      cameraFps: app.cameraFps,
      renderFps: app.renderFps,
      inferenceFps: app.inferenceFps,
      detectionFps: app.inferenceFps,
      inferenceMs: +app.inferenceMs.toFixed(2),
      latestResultAgeMs: app.latestResultAgeMs,
      usesVideoFrameCallback: app.usesVideoFrameCallback,
      renderer: scene.getRendererInfo(),
    };
  },
  getLatency() {
    return {
      gestureToVisibleMs: latencyTracker.lastFirstResponseMs,
      handToObjectMs: latencyTracker.lastHandObjectMs,
      reconstructionMs: latencyTracker.lastTransitionCompleteMs,
      lastEvent: latencyTracker.lastEventMeta,
      pendingEvent: Boolean(latencyTracker.pendingEvent),
    };
  },
  getState() {
    return {
      started: app.experienceStarted,
      previewMode: app.previewMode,
      trackerReady: app.trackerReady,
      calibrated: app.calibrated,
      appState: app.state,
      flow: flow.getState(),
      mirror: app.mirror,
      selectedId: controller.getSelectedId(),
      attached: controller.attached,
      transition: controller.getTransitionState(),
      ready: [...controller.items.keys()],
      failed: [...controller.errors.keys()],
      quality: quality.getState(),
      trackingCount: app.trackingCount,
      camera: getCameraInfo(app.cameraHandle, elements.video, app.mirror),
      placements: controller.getPlacementState(),
      spatial: {
        calibrated: spatial.calibrated,
        handLengthWorld: +spatial.handLengthWorld.toFixed(3),
        spanFactor: +spatial.spanFactor.toFixed(3),
        depthFactor: +spatial.depthFactor.toFixed(3),
        scaleFactor: +spatial.scaleFactor.toFixed(3),
        baselineSpan: spatial.baselineSpan !== null ? +spatial.baselineSpan.toFixed(3) : null,
        baselineApparent: spatial.baselineApparent !== null
          ? +spatial.baselineApparent.toFixed(3)
          : null,
        orientation: {
          yaw: +spatial.orientation.yaw.toFixed(3),
          pitch: +spatial.orientation.pitch.toFixed(3),
          roll: +spatial.orientation.roll.toFixed(3),
        },
        cuboid: cuboidDims(spatial.handLengthWorld, {
          widthMul: HAND_SCALE.cuboidWidthMul,
          heightMul: HAND_SCALE.cuboidHeightMul,
          depthMul: HAND_SCALE.cuboidDepthMul,
        }),
      },
      performance: this.getPerformance(),
      latency: this.getLatency(),
      diagnostics: {
        visible: app.diagnosticsVisible,
        toggle: () => { app.diagnosticsVisible = !app.diagnosticsVisible; },
      },
    };
  },
};

// Enable diagnostics with ?diagnostics=1
if (new URLSearchParams(window.location.search).has('diagnostics')) {
  app.diagnosticsVisible = true;
}

updateObjectLabel();
requestAnimationFrame(animate);
