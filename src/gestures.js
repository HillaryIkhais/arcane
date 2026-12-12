import { analyzeHand, classifyGesture, palmCenter } from './gestureMath.js';
import { OneEuroVector2 } from './smoothing.js';

function getHandedness(result, index) {
  const categories = result.handedness?.[index] ?? result.handednesses?.[index] ?? [];
  const category = categories[0];
  return {
    label: category?.categoryName ?? category?.displayName ?? `Hand ${index + 1}`,
    score: category?.score ?? 0,
  };
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * ARCANE's two explicit roles:
 * - viewer-left hand: the primary spatial anchor;
 * - viewer-right hand: open palm dissolves, closed fist reconstructs.
 *
 * Displayed X (mirrored consistently with the video) drives assignment. IDs
 * are matched by position before roles are decided so anatomical handedness
 * labels flipping during a crossing cannot swap the two hands.
 */
export class GestureInterpreter {
  constructor(settings, { mirror = true } = {}) {
    this.settings = settings;
    this.mirror = Boolean(mirror);
    this.handStates = new Map();
    this.primaryId = null;
    this.controlId = null;
    // Pinch-to-vanish interaction state (primary hand only). Explicit
    // lifecycle: ready -> pinched (contact confirmed) -> separating
    // (latched once separation begins) -> re-armed by the app only when the
    // object lifecycle completes. Timers never drive this; gestures do.
    this.pinchInteraction = { state: 'ready', contactFrames: 0, ratio: null, apartSince: null };
    this.roleAmbiguous = false;
    this.roleSwapCandidate = null;
    this.controlMemory = {
      lastPose: 'neutral',
      blockedPose: null,
      lastEvent: null,
      lastEventAt: -Infinity,
      eventCount: 0,
      duplicateCount: 0,
      missedCount: 0,
    };
  }

  setMirror(mirror) {
    this.mirror = Boolean(mirror);
  }

  process(result, timestampMs) {
    if (!result?.landmarks?.length) {
      this.primaryId = null;
      this.controlId = null;
      // Tracking dropout preserves the pinch lifecycle: the controller may
      // already have hidden the form (pinched) or latched the dissolve
      // (separating). Resetting here would strand an invisible frozen
      // object with no separating event ever to come. Reacquisition resumes
      // detection from the preserved state; only the app's lifecycle
      // (ACTIVE phase / session reset) re-arms.
      this.pinchInteraction.ratio = null;
      this.roleAmbiguous = false;
      this.roleSwapCandidate = null;
      return this.createSnapshot([], null, null, null, 0, null);
    }

    const handednessEntries = result.landmarks.map((_, index) => getHandedness(result, index));
    const labelCounts = new Map();
    for (const entry of handednessEntries) {
      labelCounts.set(entry.label, (labelCounts.get(entry.label) ?? 0) + 1);
    }

    const rawHands = result.landmarks.map((landmarks, index) => {
      const handedness = handednessEntries[index];
      const rawId = labelCounts.get(handedness.label) > 1
        ? `${handedness.label}-${index}`
        : handedness.label;
      const displayX = this.mirror ? 1 - (landmarks[0]?.x ?? 0.5) : landmarks[0]?.x ?? 0.5;
      return { landmarks, handedness, rawId, displayX };
    });

    const assignedIds = this.matchHandIds(rawHands);
    const hands = rawHands.map((raw, index) => {
      const id = assignedIds[index];
      const metrics = analyzeHand(raw.landmarks, {
        width: result.imageWidth ?? result.frameWidth ?? 640,
        height: result.imageHeight ?? result.frameHeight ?? 480,
      });
      const previous = this.handStates.get(id) ?? this.createHandState(timestampMs);
      const classification = classifyGesture(
        metrics,
        previous.pinching,
        this.settings,
        previous.confirmedPose,
      );
      const candidate = this.updatePoseCandidate(previous, classification, timestampMs);
      const filteredPinchPoint = previous.positionFilter.filter(metrics.pinchPoint, timestampMs);
      const filteredAngle = this.smoothAngle(previous, metrics.indexAngle, timestampMs);

      const state = {
        ...previous,
        id,
        label: raw.handedness.label,
        score: raw.handedness.score,
        landmarks: raw.landmarks,
        metrics,
        filteredPinchPoint,
        filteredAngle,
        pinching: classification.pinching,
        pose: candidate.confirmed ? candidate.pose : previous.confirmedPose,
        unconfirmedPose: candidate.pose,  // Available for role assignment before confirmation
        confirmedPose: candidate.confirmed ? candidate.pose : previous.confirmedPose,
        confidence: candidate.confidence,
        poseCandidate: candidate,
        displayX: raw.displayX,
        mirroredX: raw.displayX,
        palmPoint: metrics.palmPoint,
        frameTimestampMs: result.frameTimestampMs ?? timestampMs,
        inferenceCompletedAtMs: result.inferenceCompletedAtMs ?? null,
        lastSeen: timestampMs,
      };
      this.handStates.set(id, state);
      return state;
    });

    const activeIds = new Set(hands.map((hand) => hand.id));
    for (const id of this.handStates.keys()) {
      if (!activeIds.has(id)) this.handStates.delete(id);
    }

    const { primary, control, ambiguous } = this.assignRoles(hands, timestampMs);
    this.primaryId = primary?.id ?? null;
    this.controlId = control?.id ?? null;
    this.roleAmbiguous = ambiguous;
    if (this.controlId !== control?.id && control?.id !== this.controlMemory.boundId) {
      this.controlMemory.boundId = this.controlId;
      this.controlMemory.lastPose = 'neutral';
      this.controlMemory.blockedPose = null;
    }

    const controlEventMeta = this.updateControlGesture(control, timestampMs);
    const pinchEvent = this.updatePinchInteraction(primary, timestampMs);
    return this.createSnapshot(
      hands,
      primary,
      control,
      controlEventMeta?.type ?? null,
      hands.length,
      controlEventMeta,
      pinchEvent,
    );
  }

  createHandState(timestampMs) {
    return {
      pinching: false,
      confirmedPose: 'neutral',
      confidence: 0,
      poseCandidate: null,
      positionFilter: new OneEuroVector2({ minCutoff: 1.35, beta: 0.045, dCutoff: 1 }),
      filteredAngle: null,
      lastFilterTimestamp: timestampMs,
      lastSeen: timestampMs,
    };
  }

  /** Reuse a nearby previous ID so left/right label flips do not reset roles. */
  matchHandIds(rawHands) {
    const available = new Map();
    for (const [id, state] of this.handStates) {
      available.set(id, { id, point: state.palmPoint ?? { x: state.displayX, y: 0.5 } });
    }
    const taken = new Set();
    return rawHands.map((raw) => {
      let bestId = null;
      let bestDistance = Infinity;
      const point = palmCenter(raw.landmarks);
      for (const [id, candidate] of available) {
        if (taken.has(id)) continue;
        const separation = distance(point, candidate.point);
        if (separation < bestDistance && separation < 0.22) {
          bestDistance = separation;
          bestId = id;
        }
      }
      if (bestId) {
        taken.add(bestId);
        return bestId;
      }
      let id = raw.rawId;
      let suffix = 2;
      while (taken.has(id) || this.handStates.has(id) && !available.has(id)) {
        id = `${raw.rawId}-${suffix}`;
        suffix += 1;
      }
      taken.add(id);
      return id;
    });
  }

  updatePoseCandidate(previous, classification, timestampMs) {
    const pose = classification.pose;
    const confidence = classification.confidence;
    const maxDropout = this.settings.gestureDropoutFrames ?? 1;
    let candidate = previous.poseCandidate;

    if (candidate && pose === candidate.pose) {
      // Same pose on a fresh inference frame: extend the candidate.
      candidate = {
        ...candidate,
        frames: candidate.frames + 1,
        gapFrames: 0,
        confidence: Math.max(candidate.confidence, confidence),
      };
    } else if (
      candidate &&
      candidate.frames >= 1 &&
      (candidate.gapFrames ?? 0) < maxDropout &&
      (pose === 'neutral' || candidate.transient)
    ) {
      // A single noisy result must not destroy a held gesture. Keep the
      // candidate and its confirmation; do not advance the frame counter.
      // A genuine pose change (open→fist) never takes this branch.
      candidate = { ...candidate, gapFrames: (candidate.gapFrames ?? 0) + 1 };
    } else {
      candidate = {
        pose,
        since: timestampMs,
        frames: 1,
        gapFrames: 0,
        confidence,
      };
    }

    const minFrames = this.settings.gestureConfirmFrames ?? 2;
    const frameMs = 1000 / (this.settings.targetFps ?? 30);
    const minHoldMs = this.settings.gestureHoldMs ?? 67;
    const confirmed = candidate.frames >= minFrames
      && timestampMs - candidate.since >= minHoldMs - (minFrames - 1) * frameMs
      && candidate.confidence >= (this.settings.gestureConfidenceMin ?? 0.65);
    return { ...candidate, confirmed };
  }

  assignRoles(hands, timestampMs) {
    if (hands.length === 0) {
      this.roleSwapCandidate = null;
      return { primary: null, control: null, ambiguous: false };
    }

    if (hands.length === 1) {
      this.roleSwapCandidate = null;
      const hand = hands[0];
      // Use unconfirmedPose for a fast single-hand decision, but remember the
      // established role so the anchor hand briefly curling a finger cannot
      // become the control hand and switch the object by accident.
      const pose = hand.unconfirmedPose ?? hand.pose ?? 'neutral';
      if (hand.id === this.primaryId) {
        return { primary: hand, control: null, ambiguous: false };
      }
      // Before activation, a hand remembered as the control must still be able
      // to become the L-shaped primary. Once a primary exists, role memory wins
      // so a control hand briefly pointing cannot steal the anchor.
      if (this.primaryId === null && pose === 'point') {
        return { primary: hand, control: null, ambiguous: false };
      }
      if (hand.id === this.controlId) {
        return { primary: null, control: hand, ambiguous: false };
      }
      if (pose === 'open' || pose === 'fist') {
        return { primary: null, control: hand, ambiguous: false };
      }
      // The L-shaped activation hand must always be treated as the primary.
      return { primary: hand, control: null, ambiguous: false };
    }

    const ordered = [...hands].sort((first, second) => first.displayX - second.displayX);
    const previousPrimary = hands.find((hand) => hand.id === this.primaryId);
    const previousControl = hands.find((hand) => hand.id === this.controlId);
    const separation = previousPrimary && previousControl
      ? Math.abs(previousPrimary.displayX - previousControl.displayX)
      : Infinity;
    const expectedPrimary = ordered[0];
    const expectedControl = ordered[1];
    const matchesMemory = previousPrimary?.id === expectedPrimary.id
      && previousControl?.id === expectedControl.id;

    if (matchesMemory && separation >= 0.06) {
      this.roleSwapCandidate = null;
      return { primary: expectedPrimary, control: expectedControl, ambiguous: false };
    }

    const crossing = separation < 0.06;
    if (crossing) {
      this.roleSwapCandidate = null;
      return {
        primary: previousPrimary ?? expectedPrimary,
        control: previousControl ?? expectedControl,
        ambiguous: true,
      };
    }

    if (previousPrimary && previousControl) {
      if (!this.roleSwapCandidate) {
        this.roleSwapCandidate = { since: timestampMs, primaryId: expectedPrimary.id };
      }
      const stableEnough = timestampMs - this.roleSwapCandidate.since >= (this.settings.roleLockMs ?? 120)
        && this.roleSwapCandidate.primaryId === expectedPrimary.id;
      if (!stableEnough) {
        return { primary: previousPrimary, control: previousControl, ambiguous: true };
      }
    }

    this.roleSwapCandidate = null;
    return { primary: expectedPrimary, control: expectedControl, ambiguous: false };
  }

  smoothAngle(previousState, rawAngle, timestampMs) {
    if (!Number.isFinite(rawAngle)) return previousState.filteredAngle ?? 0;
    if (!Number.isFinite(previousState.filteredAngle)) return rawAngle;

    const deltaSeconds = Math.max((timestampMs - previousState.lastFilterTimestamp) / 1000, 1 / 240);
    let difference = (rawAngle - previousState.filteredAngle + Math.PI) % (Math.PI * 2) - Math.PI;
    if (difference < -Math.PI) difference += Math.PI * 2;
    const blend = 1 - Math.exp(-10 * deltaSeconds);
    return previousState.filteredAngle + difference * blend;
  }

  updateControlGesture(control, timestampMs) {
    const memory = this.controlMemory;
    const candidate = control?.poseCandidate ?? null;
    const metrics = control?.metrics ?? null;
    // A real closed fist very often rests the thumb against the index finger.
    // The general classifier reads thumb-tip/index-tip contact as a PINCH and
    // forces the pose to neutral, so the materialize event was never emitted
    // for an ordinary fist. Pinch has no meaning on the CONTROL hand: a fully
    // curled hand there is a fist whether or not the thumb touches the index.
    // The primary hand keeps the original pinch semantics (pinch-to-vanish).
    const fistGeometry = Boolean(metrics)
      && (metrics.extendedCount ?? 4) <= (this.settings.fistEnterCount ?? 1)
      && (metrics.extensionScore ?? 1) <= (this.settings.fistExtensionScoreMax ?? 0.35);
    const classifiedPose = candidate?.pose ?? 'neutral';
    const pose = classifiedPose === 'fist' || fistGeometry ? 'fist' : classifiedPose;
    const confidence = fistGeometry && classifiedPose !== 'fist'
      ? Math.max(0, Math.min(1, 1 - (metrics?.extensionScore ?? 1)))
      : candidate?.confidence ?? 0;
    const frames = candidate?.frames ?? 0;

    if (pose !== memory.lastPose) {
      // Any pose change re-arms the controller, including a direct
      // open→fist transition without an intervening neutral frame.
      memory.blockedPose = null;
      memory.lastPose = pose;
    }

    if (!control || pose !== 'open' && pose !== 'fist') return null;

    // Exactly two confident inference frames are enough. Ambiguous crossings
    // and a confidence dip suspend events instead of firing from the wrong hand.
    const ready = Boolean(candidate?.confirmed) ||
      (frames >= (this.settings.gestureConfirmFrames ?? 2) &&
        confidence >= (this.settings.gestureConfidenceMin ?? 0.65));
    if (!ready || this.roleAmbiguous) {
      memory.missedCount += 1;
      return null;
    }

    if (memory.blockedPose === pose) {
      memory.duplicateCount += 1;
      return null;
    }
    if (pose === memory.lastEvent?.pose
      && timestampMs - memory.lastEventAt < (this.settings.gestureRearmMs ?? 90)) {
      memory.duplicateCount += 1;
      return null;
    }

    const wallClockMs = performance.now();
    const eventMeta = {
      type: pose === 'open' ? 'dissolve' : 'materialize',
      pose,
      confidence,
      frames,
      // All five timestamps required by the latency brief. The frame timestamp
      // is the instant of the newest video frame handed to MediaPipe; the wall
      // clock fields let main.js measure acceptance and first rendered frame.
      frameTimestampMs: control?.frameTimestampMs ?? timestampMs,
      detectionTimestampMs: timestampMs,
      inferenceCompletedAtMs: control?.inferenceCompletedAtMs ?? wallClockMs,
      classificationAtMs: wallClockMs,
      eventAcceptedAtMs: wallClockMs,
      animationStartAtMs: null,
      candidateSinceMs: candidate?.since ?? timestampMs,
      latencyMs: Math.max(0, timestampMs - (candidate?.since ?? timestampMs)),
    };
    memory.blockedPose = pose;
    memory.lastEvent = eventMeta;
    memory.lastEventAt = timestampMs;
    memory.eventCount += 1;
    return eventMeta;
  }

  /**
   * Pinch-to-vanish detector on the PRIMARY hand, using the palm-relative
   * thumb-tip/index-tip distance (metrics.pinchRatio). Contact needs
   * pinchVanishConfirmFrames consecutive frames at/below the contact ratio;
   * the first frame back at/above the release ratio starts separation.
   * Returns 'pinch-contact', 'pinch-separating', or null (each fires once).
   */
  updatePinchInteraction(primary, timestampMs = performance.now()) {
    const interaction = this.pinchInteraction;
    if (!primary?.metrics) {
      interaction.ratio = null;
      return null;
    }
    const ratio = primary.metrics.pinchRatio2D ?? primary.metrics.pinchRatio;
    const contactRatio = this.settings.pinchVanishContactRatio ?? 0.19;
    const releaseRatio = this.settings.pinchVanishReleaseRatio ?? 0.26;
    const confirmFrames = this.settings.pinchVanishConfirmFrames ?? 2;
    interaction.ratio = ratio;

    if (interaction.state === 'ready') {
      // Deep pinch (fingertips well past contact) confirms in one frame;
      // near-threshold contact still needs consecutive-frame confirmation.
      if (ratio <= contactRatio * 0.55) {
        interaction.state = 'pinched';
        interaction.contactFrames = 0;
        return 'pinch-contact';
      }
      interaction.contactFrames = ratio <= contactRatio ? interaction.contactFrames + 1 : 0;
      if (interaction.contactFrames >= confirmFrames) {
        interaction.state = 'pinched';
        interaction.contactFrames = 0;
        return 'pinch-contact';
      }
      return null;
    }
    if (interaction.state === 'pinched') {
      if (ratio >= releaseRatio) {
        interaction.state = 'separating';
        interaction.apartSince = null;
        return 'pinch-separating';
      }
      // Escape the dead zone between contact and release. Frame aspect and
      // hand shape mean a small but genuine opening can sit below the release
      // ratio indefinitely; the form would then stay vanished with no gesture
      // left to recover it. Fingertips held measurably OFF contact for a beat
      // are a separation too.
      // Hysteresis comes from the dwell time, not a wide ratio gap: a real
      // hand's "just lifted off" can read only ~0.01 above the contact ratio.
      const offContact = ratio > contactRatio + 0.005;
      const apartMs = this.settings.pinchVanishApartMs ?? 900;
      if (offContact) {
        interaction.apartSince ??= timestampMs;
        if (timestampMs - interaction.apartSince >= apartMs) {
          interaction.state = 'separating';
          interaction.apartSince = null;
          return 'pinch-separating';
        }
      } else {
        interaction.apartSince = null;
      }
      return null;
    }
    // 'separating' is latched: jitter cannot restart or reverse the dissolve.
    return null;
  }

  /** Re-arm after the object lifecycle completes (called by main.js). */
  rearmPinchInteraction() {
    this.pinchInteraction = { state: 'ready', contactFrames: 0, ratio: this.pinchInteraction.ratio, apartSince: null };
  }

  createSnapshot(hands, primary, control, controlEvent, trackingCount, controlEventMeta, pinchEvent = null) {
    const memory = this.controlMemory;
    return {
      hands,
      primary,
      control,
      controlEvent,
      controlEventMeta,
      trackingCount,
      roleAmbiguous: this.roleAmbiguous,
      primaryId: this.primaryId,
      controlId: this.controlId,
      eventCount: memory.eventCount,
      duplicateCount: memory.duplicateCount,
      missedCount: memory.missedCount,
      pinchActive: Boolean(primary?.pinching),
      pinchPoint: primary?.filteredPinchPoint ?? null,
      pinchEvent,
      pinchInteractionState: this.pinchInteraction.state,
      pinchRatio: primary?.metrics?.pinchRatio2D ?? primary?.metrics?.pinchRatio ?? null,
      pinchDistancePx: primary?.metrics?.pinchDistancePx ?? null,
      palmWidthPx: primary?.metrics?.palmWidthPx ?? null,
      indexAngle: primary?.filteredAngle ?? null,
    };
  }
}
