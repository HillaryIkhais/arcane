export const TRANSITION_PHASES = Object.freeze({
  IDLE: 'idle',
  MATERIALIZING: 'materializing',
  SETTLING: 'settling',
  ACTIVE: 'active',
  DISSOLVING: 'dissolving',
  ENERGY_CLOUD: 'energy_cloud',
  WAITING_FOR_NEXT: 'waiting_for_next',
  DISPOSED: 'disposed',
  // Legacy aliases retained for QA scripts that still read the old names.
  ENERGY_FLOW: 'energy_cloud',
  PARTICLE_CLOUD: 'energy_cloud',
});

/**
 * ARCANE transition FSM:
 *
 *   ACTIVE → DISSOLVING → ENERGY_CLOUD → MATERIALIZING → SETTLING → ACTIVE
 *
 * A fist seen during DISSOLVING queues exactly one materialization request;
 * reconstruction starts as soon as the energy cloud has had time to form.
 * With no request the particles remain a living cloud instead of forcing the
 * viewer through an empty waiting screen.
 */
export class TransitionController {
  constructor({
    disintegrateDuration = 1.25,
    energyFlowDuration = 0.55,
    materializeDuration = 1.4,
    settleDuration = 0.38,
    holdDuration = 0.18,
    onPhaseChange = () => {},
    onMaterializeRequest = null,
  } = {}) {
    this.disintegrateDuration = disintegrateDuration;
    this.energyFlowDuration = energyFlowDuration;
    this.materializeDuration = materializeDuration;
    this.settleDuration = settleDuration;
    this.holdDuration = holdDuration;
    this.onPhaseChange = onPhaseChange;
    this.onMaterializeRequest = onMaterializeRequest;
    this.phase = TRANSITION_PHASES.IDLE;
    this.elapsed = 0;
    this.direction = 1;
    this.autoMaterialize = false;
    this.queuedMaterialize = false;
    this.earlyHandoff = false;
    this.frozen = false;
    this.lastAnimationStartAtMs = null;
    this.lastAcceptedEvent = null;
  }

  get progress() {
    const duration = this.durationForPhase(this.phase);
    if (!duration) return 0;
    return Math.min(1, this.elapsed / duration);
  }

  /** 0 → 1 envelope used by the ambient field during a transition. */
  get energy() {
    if (this.phase === TRANSITION_PHASES.ENERGY_CLOUD) {
      return 0.58 + Math.sin(this.progress * Math.PI) * 0.42;
    }
    if (this.phase === TRANSITION_PHASES.DISSOLVING) return this.progress * 0.5;
    if (this.phase === TRANSITION_PHASES.MATERIALIZING) return 0.75 * (1 - this.progress);
    if (this.phase === TRANSITION_PHASES.SETTLING) return 0.25 * (1 - this.progress);
    return 0;
  }

  durationForPhase(phase) {
    if (phase === TRANSITION_PHASES.DISSOLVING) return this.disintegrateDuration;
    if (phase === TRANSITION_PHASES.ENERGY_CLOUD) return this.energyFlowDuration;
    if (phase === TRANSITION_PHASES.MATERIALIZING) return this.materializeDuration;
    if (phase === TRANSITION_PHASES.SETTLING) return this.settleDuration;
    if (phase === TRANSITION_PHASES.WAITING_FOR_NEXT) return this.holdDuration;
    return 0;
  }

  setPhase(phase) {
    if (phase === this.phase) return;
    const previous = this.phase;
    this.phase = phase;
    this.elapsed = 0;
    this.onPhaseChange(phase, previous);
  }

  reveal() {
    if (this.phase !== TRANSITION_PHASES.IDLE) return false;
    this.setPhase(TRANSITION_PHASES.MATERIALIZING);
    return true;
  }

  present() {
    if (this.phase === TRANSITION_PHASES.ACTIVE) return false;
    const previous = this.phase;
    this.phase = TRANSITION_PHASES.ACTIVE;
    this.elapsed = 0;
    this.queuedMaterialize = false;
    this.earlyHandoff = false;
    this.onPhaseChange(TRANSITION_PHASES.ACTIVE, previous);
    return true;
  }

  /** Open palm: erode the active model into its own surface particles. */
  requestDissolve({ direction = 1, autoMaterialize = false, eventMeta = null } = {}) {
    if (this.phase !== TRANSITION_PHASES.ACTIVE && this.phase !== TRANSITION_PHASES.IDLE) return false;
    this.direction = direction;
    this.autoMaterialize = autoMaterialize;
    this.queuedMaterialize = false;
    this.earlyHandoff = false;
    this.lastAcceptedEvent = eventMeta;
    this.lastAnimationStartAtMs = performance.now();
    if (eventMeta) eventMeta.animationStartAtMs = this.lastAnimationStartAtMs;
    this.setPhase(TRANSITION_PHASES.DISSOLVING);
    return true;
  }

  /** Closed fist: reconstruct the waiting field into the next object. */
  requestMaterialize(direction = this.direction, eventMeta = null) {
    if (this.phase === TRANSITION_PHASES.DISSOLVING) {
      // Only one queued request; repeated fist events cannot stack transitions.
      this.queuedMaterialize = true;
      this.direction = direction;
      this.lastAcceptedEvent = eventMeta;
      return true;
    }
    if (
      this.phase !== TRANSITION_PHASES.ENERGY_CLOUD &&
      this.phase !== TRANSITION_PHASES.WAITING_FOR_NEXT
    ) return false;
    this.queuedMaterialize = false;
    this.autoMaterialize = false;
    this.direction = direction;
    this.lastAcceptedEvent = eventMeta;
    this.lastAnimationStartAtMs = performance.now();
    if (eventMeta) eventMeta.animationStartAtMs = this.lastAnimationStartAtMs;
    this.setPhase(TRANSITION_PHASES.MATERIALIZING);
    return true;
  }

  switchImmediate(direction = 1) {
    const previous = this.phase;
    this.direction = direction;
    this.phase = TRANSITION_PHASES.IDLE;
    this.elapsed = 0;
    this.autoMaterialize = false;
    this.queuedMaterialize = false;
    this.earlyHandoff = false;
    this.frozen = false;
    this.onPhaseChange(TRANSITION_PHASES.IDLE, previous);
    return true;
  }

  reset() {
    this.phase = TRANSITION_PHASES.IDLE;
    this.elapsed = 0;
    this.autoMaterialize = false;
    this.queuedMaterialize = false;
    this.earlyHandoff = false;
    this.frozen = false;
  }

  /** QA only: seek a phase and hold it for deterministic frame captures. */
  debugSeek(phase, progress = 0) {
    this.setPhase(phase);
    const duration = this.durationForPhase(phase);
    this.elapsed = Math.max(0, Math.min(1, progress)) * duration;
    this.frozen = true;
    return true;
  }

  debugUnfreeze() {
    this.frozen = false;
    return true;
  }

  update(delta) {
    if (this.frozen || !Number.isFinite(delta) || delta <= 0) return;
    // A stalled tab must not teleport through a whole phase: with 0.3–0.34 s
    // phases, a single 300 ms frame used to skip the entire dissolve and dump
    // every particle at full opacity in one frame. Advance at most 120 ms per
    // update; normal 60 fps frames are unaffected and slow frames still move
    // in real time instead of jumping.
    const step = Math.min(delta, 0.12);

    if (this.phase === TRANSITION_PHASES.DISSOLVING) {
      this.elapsed += step;
      // A fist seen mid-erosion starts the handoff after ~65% of the dissolve;
      // the object controller keeps the remaining erosion visible in the
      // energy-cloud phase, so no dead time is added.
      if (this.queuedMaterialize && this.elapsed >= this.disintegrateDuration * 0.65) {
        this.earlyHandoff = true;
        this.setPhase(TRANSITION_PHASES.ENERGY_CLOUD);
        return;
      }
      if (this.elapsed >= this.disintegrateDuration) {
        this.earlyHandoff = false;
        this.setPhase(TRANSITION_PHASES.ENERGY_CLOUD);
      }
      return;
    }

    if (this.phase === TRANSITION_PHASES.ENERGY_CLOUD) {
      this.elapsed += step;
      const ready = this.elapsed >= this.energyFlowDuration;
      if (ready && (this.queuedMaterialize || this.autoMaterialize)) {
        // The object controller owns identity selection. Delegating here keeps
        // the incoming mesh, its precomputed target and the particle pool in
        // sync; a bare phase change would re-form the outgoing object.
        const accepted = this.onMaterializeRequest?.(this.direction);
        if (!accepted) {
          this.queuedMaterialize = false;
          this.autoMaterialize = false;
          this.requestMaterialize(this.direction);
        }
      }
      return;
    }

    if (this.phase === TRANSITION_PHASES.WAITING_FOR_NEXT) {
      this.elapsed += step;
      if (this.autoMaterialize) {
        const accepted = this.onMaterializeRequest?.(this.direction);
        if (!accepted) {
          this.autoMaterialize = false;
          this.requestMaterialize(this.direction);
        }
      }
      return;
    }

    if (this.phase === TRANSITION_PHASES.MATERIALIZING) {
      this.elapsed += step;
      if (this.elapsed >= this.materializeDuration) {
        this.setPhase(TRANSITION_PHASES.SETTLING);
      }
      return;
    }

    if (this.phase === TRANSITION_PHASES.SETTLING) {
      this.elapsed += step;
      if (this.elapsed >= this.settleDuration) {
        this.setPhase(TRANSITION_PHASES.ACTIVE);
        this.autoMaterialize = false;
        this.queuedMaterialize = false;
        this.earlyHandoff = false;
      }
    }
  }
}
