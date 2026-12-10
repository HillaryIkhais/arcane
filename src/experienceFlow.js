import { TRANSITION_PHASES } from './transitionController.js';

/**
 * The corrected ARCANE interaction sequence.
 *
 *   CAMERA_IDLE
 *     → ACTIVATION_DETECTED      (primary L-pose confirmed)
 *     → ENVIRONMENT_ENTERING     (cuboid draws, spatial anchor established)
 *     → INITIAL_MATERIALIZATION  (first Swan forms near the index fingertip)
 *     → ACTIVE                   (primary holds position, secondary transforms)
 *     → DISSOLVING → PARTICLE_TRANSITION → MATERIALIZING → SETTLING → ACTIVE
 *
 * A sustained primary-hand fist leaves ACTIVE:
 *     ACTIVE → DEACTIVATING → CAMERA_IDLE
 *
 * TRACKING_LOST preserves the current visual state and the last stable anchor.
 * It never fabricates a gesture. A sustained absence returns to CAMERA_IDLE so
 * the L-pose can activate the experience again.
 *
 * The existing TransitionController remains the animation sub-FSM. This class
 * is the authoritative experience state: every change is checked against an
 * explicit transition table, so invalid jumps are rejected rather than guessed.
 */
export const FLOW_STATES = Object.freeze({
  CAMERA_IDLE: 'camera_idle',
  ACTIVATION_DETECTED: 'activation_detected',
  ENVIRONMENT_ENTERING: 'environment_entering',
  INITIAL_MATERIALIZATION: 'initial_materialization',
  ACTIVE: 'active',
  DISSOLVING: 'dissolving',
  PARTICLE_TRANSITION: 'particle_transition',
  MATERIALIZING: 'materializing',
  SETTLING: 'settling',
  DEACTIVATING: 'deactivating',
  TRACKING_LOST: 'tracking_lost',
});

const ACTIVE_STATES = new Set([
  FLOW_STATES.ENVIRONMENT_ENTERING,
  FLOW_STATES.INITIAL_MATERIALIZATION,
  FLOW_STATES.ACTIVE,
  FLOW_STATES.DISSOLVING,
  FLOW_STATES.PARTICLE_TRANSITION,
  FLOW_STATES.MATERIALIZING,
  FLOW_STATES.SETTLING,
  FLOW_STATES.DEACTIVATING,
  FLOW_STATES.TRACKING_LOST,
]);

const GESTURE_STATES = new Set([
  FLOW_STATES.ACTIVE,
  FLOW_STATES.DISSOLVING,
  FLOW_STATES.PARTICLE_TRANSITION,
  FLOW_STATES.MATERIALIZING,
  FLOW_STATES.SETTLING,
]);

// A sustained primary-hand exit is allowed from any live spatial state. It is
// never allowed from TRACKING_LOST or from an exit already in progress.
const EXITABLE_STATES = new Set([
  FLOW_STATES.ENVIRONMENT_ENTERING,
  FLOW_STATES.INITIAL_MATERIALIZATION,
  FLOW_STATES.ACTIVE,
  FLOW_STATES.DISSOLVING,
  FLOW_STATES.PARTICLE_TRANSITION,
  FLOW_STATES.MATERIALIZING,
  FLOW_STATES.SETTLING,
]);

const ALLOWED_BASE = {
  [FLOW_STATES.CAMERA_IDLE]: [FLOW_STATES.ACTIVATION_DETECTED],
  [FLOW_STATES.ACTIVATION_DETECTED]: [FLOW_STATES.ENVIRONMENT_ENTERING, FLOW_STATES.CAMERA_IDLE],
  [FLOW_STATES.ENVIRONMENT_ENTERING]: [FLOW_STATES.INITIAL_MATERIALIZATION, FLOW_STATES.CAMERA_IDLE],
  [FLOW_STATES.INITIAL_MATERIALIZATION]: [
    FLOW_STATES.MATERIALIZING, FLOW_STATES.SETTLING, FLOW_STATES.ACTIVE, FLOW_STATES.CAMERA_IDLE,
  ],
  [FLOW_STATES.ACTIVE]: [
    FLOW_STATES.DISSOLVING, FLOW_STATES.MATERIALIZING,
    FLOW_STATES.DEACTIVATING, FLOW_STATES.CAMERA_IDLE,
  ],
  [FLOW_STATES.DISSOLVING]: [
    FLOW_STATES.PARTICLE_TRANSITION, FLOW_STATES.MATERIALIZING, FLOW_STATES.CAMERA_IDLE,
  ],
  [FLOW_STATES.PARTICLE_TRANSITION]: [FLOW_STATES.MATERIALIZING, FLOW_STATES.CAMERA_IDLE],
  [FLOW_STATES.MATERIALIZING]: [FLOW_STATES.SETTLING, FLOW_STATES.CAMERA_IDLE],
  [FLOW_STATES.SETTLING]: [
    FLOW_STATES.ACTIVE, FLOW_STATES.DEACTIVATING, FLOW_STATES.CAMERA_IDLE,
  ],
  [FLOW_STATES.DEACTIVATING]: [FLOW_STATES.CAMERA_IDLE],
  // A returning hand resumes the exact state it left.
  [FLOW_STATES.TRACKING_LOST]: [...ACTIVE_STATES].filter((state) => state !== FLOW_STATES.TRACKING_LOST)
    .concat(FLOW_STATES.CAMERA_IDLE),
};

// Any live spatial state may be preserved through brief tracking loss. The
// DEACTIVATING fade is deliberately excluded: it must finish even if the hand
// disappears halfway through the exit animation.
for (const state of ACTIVE_STATES) {
  if (state === FLOW_STATES.TRACKING_LOST || state === FLOW_STATES.DEACTIVATING) continue;
  if (!ALLOWED_BASE[state].includes(FLOW_STATES.TRACKING_LOST)) {
    ALLOWED_BASE[state].push(FLOW_STATES.TRACKING_LOST);
  }
}

// The primary exit route is explicit from every state where a spatial form is
// already present, including mid-transition.
for (const state of EXITABLE_STATES) {
  if (!ALLOWED_BASE[state].includes(FLOW_STATES.DEACTIVATING)) {
    ALLOWED_BASE[state].push(FLOW_STATES.DEACTIVATING);
  }
}

const ALLOWED = Object.freeze(ALLOWED_BASE);

const TRANSITION_TO_FLOW = Object.freeze({
  [TRANSITION_PHASES.DISSOLVING]: FLOW_STATES.DISSOLVING,
  [TRANSITION_PHASES.ENERGY_CLOUD]: FLOW_STATES.PARTICLE_TRANSITION,
  [TRANSITION_PHASES.WAITING_FOR_NEXT]: FLOW_STATES.PARTICLE_TRANSITION,
  [TRANSITION_PHASES.MATERIALIZING]: FLOW_STATES.MATERIALIZING,
  [TRANSITION_PHASES.SETTLING]: FLOW_STATES.SETTLING,
  [TRANSITION_PHASES.ACTIVE]: FLOW_STATES.ACTIVE,
});

export class ExperienceFlow {
  constructor({
    settings = {},
    onStateChange = () => {},
    onEnvironment = () => {},
    onInitialMaterialize = () => {},
    onDeactivate = () => {},
    onIdle = () => {},
    onTrackingLost = () => {},
  } = {}) {
    this.settings = settings;
    this.onStateChange = onStateChange;
    this.onEnvironment = onEnvironment;
    this.onInitialMaterialize = onInitialMaterialize;
    this.onDeactivate = onDeactivate;
    this.onIdle = onIdle;
    this.onTrackingLost = onTrackingLost;

    this.state = FLOW_STATES.CAMERA_IDLE;
    this.previousState = null;
    this.resumeState = null;
    this.enteredAt = performance.now();
    this.lastPrimarySeenAt = null;
    this.pointHeld = false;
    this.exitSince = null;
    this.preview = false;
    this.rejectedTransitions = 0;
  }

  get environmentVisible() {
    return ACTIVE_STATES.has(this.state);
  }

  get gesturesLive() {
    return GESTURE_STATES.has(this.state);
  }

  get trackingLost() {
    return this.state === FLOW_STATES.TRACKING_LOST;
  }

  setState(next, now = performance.now()) {
    if (next === this.state) return false;
    const allowed = ALLOWED[this.state] ?? [];
    if (!allowed.includes(next)) {
      this.rejectedTransitions += 1;
      return false;
    }
    const previous = this.state;
    this.state = next;
    this.previousState = previous;
    this.enteredAt = now;
    this.onStateChange(next, previous);

    if (next === FLOW_STATES.ENVIRONMENT_ENTERING) this.onEnvironment();
    if (next === FLOW_STATES.INITIAL_MATERIALIZATION) this.onInitialMaterialize();
    if (next === FLOW_STATES.DEACTIVATING) this.onDeactivate();
    if (next === FLOW_STATES.TRACKING_LOST) this.onTrackingLost();
    if (next === FLOW_STATES.CAMERA_IDLE) {
      this.resumeState = null;
      // Do not clear pointHeld here: a held L pose during the exit fade must
      // not immediately re-summon the experience on the next frame.
      this.exitSince = null;
      this.lastPrimarySeenAt = null;
      this.onIdle();
    }
    return true;
  }

  /** Call on every inference result that knows about the primary hand. */
  notePrimary(visible, pointPose, now = performance.now()) {
    if (this.preview) return;
    if (visible) {
      this.lastPrimarySeenAt = now;
      if (this.state === FLOW_STATES.TRACKING_LOST) {
        this.exitSince = null;
        const resume = this.resumeState ?? FLOW_STATES.ACTIVE;
        this.resumeState = null;
        this.setState(resume, now);
      }
    }

    const risingPoint = Boolean(pointPose) && !this.pointHeld;
    this.pointHeld = Boolean(pointPose);
    if (risingPoint && this.state === FLOW_STATES.CAMERA_IDLE) {
      this.setState(FLOW_STATES.ACTIVATION_DETECTED, now);
    }
  }

  /**
   * Primary-hand exit. Only the viewer-left fist can call this, so a viewer-
   * right fist still means "materialize next" and can never close the space.
   * The gesture interpreter has already confirmed the pose; this hold adds a
   * deliberate-style guard against a flex.
   */
  notePrimaryExit(fistPose, now = performance.now()) {
    if (this.preview || !fistPose) {
      this.exitSince = null;
      return false;
    }
    if (!EXITABLE_STATES.has(this.state)) {
      this.exitSince = null;
      return false;
    }
    if (this.exitSince === null) this.exitSince = now;
    if (now - this.exitSince >= (this.settings.exitHoldMs ?? 900)) {
      this.setState(FLOW_STATES.DEACTIVATING, now);
      return true;
    }
    return false;
  }

  /** Called by the render loop once the object dissolve and cuboid fade finish. */
  completeDeactivation(now = performance.now()) {
    if (this.preview || this.state !== FLOW_STATES.DEACTIVATING) return false;
    return this.setState(FLOW_STATES.CAMERA_IDLE, now);
  }

  /** Mirror the animation sub-FSM without allowing it to invent new states. */
  syncTransition(phase, now = performance.now()) {
    if (this.preview) return;
    if (
      this.state === FLOW_STATES.CAMERA_IDLE ||
      this.state === FLOW_STATES.ACTIVATION_DETECTED ||
      this.state === FLOW_STATES.ENVIRONMENT_ENTERING ||
      this.state === FLOW_STATES.DEACTIVATING ||
      this.state === FLOW_STATES.TRACKING_LOST
    ) return;

    if (this.state === FLOW_STATES.INITIAL_MATERIALIZATION) {
      if (phase === TRANSITION_PHASES.SETTLING) this.setState(FLOW_STATES.SETTLING, now);
      else if (phase === TRANSITION_PHASES.ACTIVE) this.setState(FLOW_STATES.ACTIVE, now);
      return;
    }

    const target = TRANSITION_TO_FLOW[phase];
    if (target && target !== this.state) this.setState(target, now);
  }

  /** Advance timed stages and tracking-loss timeouts. Called every render. */
  update(now = performance.now()) {
    if (this.preview) return this.state;

    if (
      this.state === FLOW_STATES.ACTIVATION_DETECTED &&
      now - this.enteredAt >= (this.settings.activationHoldMs ?? 70)
    ) {
      this.setState(FLOW_STATES.ENVIRONMENT_ENTERING, now);
    } else if (
      this.state === FLOW_STATES.ENVIRONMENT_ENTERING &&
      now - this.enteredAt >= (this.settings.environmentEnterMs ?? 180)
    ) {
      this.setState(FLOW_STATES.INITIAL_MATERIALIZATION, now);
    }

    // The fade is self-completing, so a dropped gesture callback cannot leave
    // the app stuck in a half-closed spatial state.
    if (
      this.state === FLOW_STATES.DEACTIVATING &&
      now - this.enteredAt >= (this.settings.exitFadeMs ?? 700)
    ) {
      this.completeDeactivation(now);
      return this.state;
    }

    const grace = this.settings.trackingGraceMs ?? 320;
    const idleTimeout = this.settings.idleTimeoutMs ?? 4200;
    if (
      ACTIVE_STATES.has(this.state) &&
      this.state !== FLOW_STATES.TRACKING_LOST &&
      this.state !== FLOW_STATES.DEACTIVATING &&
      this.lastPrimarySeenAt !== null &&
      now - this.lastPrimarySeenAt >= grace
    ) {
      this.resumeState = this.state;
      this.exitSince = null;
      this.setState(FLOW_STATES.TRACKING_LOST, now);
    } else if (
      this.state === FLOW_STATES.TRACKING_LOST &&
      this.lastPrimarySeenAt !== null &&
      now - this.lastPrimarySeenAt >= idleTimeout
    ) {
      this.setState(FLOW_STATES.CAMERA_IDLE, now);
    }
    return this.state;
  }

  reset() {
    const previous = this.state;
    this.preview = false;
    this.resumeState = null;
    this.pointHeld = false;
    this.exitSince = null;
    this.lastPrimarySeenAt = null;
    this.enteredAt = performance.now();
    if (previous !== FLOW_STATES.CAMERA_IDLE) {
      this.state = FLOW_STATES.CAMERA_IDLE;
      this.previousState = previous;
      this.onStateChange(FLOW_STATES.CAMERA_IDLE, previous);
      this.onIdle();
    }
  }

  /** Preview mode bypasses activation for local QA and the no-camera demo. */
  enterPreview() {
    const previous = this.state;
    this.preview = true;
    this.exitSince = null;
    this.state = FLOW_STATES.ACTIVE;
    this.previousState = previous;
    this.enteredAt = performance.now();
    this.onStateChange(FLOW_STATES.ACTIVE, previous);
  }

  getState() {
    return {
      state: this.state,
      previous: this.previousState,
      resume: this.resumeState,
      environmentVisible: this.environmentVisible,
      gesturesLive: this.gesturesLive,
      trackingLost: this.trackingLost,
      preview: this.preview,
      pointHeld: this.pointHeld,
      exitHeld: this.exitSince !== null,
      exitHeldMs: this.exitSince === null
        ? 0
        : +(performance.now() - this.exitSince).toFixed(1),
      elapsedMs: +(performance.now() - this.enteredAt).toFixed(1),
      rejectedTransitions: this.rejectedTransitions,
    };
  }
}
