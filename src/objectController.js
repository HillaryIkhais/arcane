import * as THREE from 'three';
import { HAND_SCALE, INTERACTION, nextObjectId, OBJECT_DEFINITIONS } from './config.js';
import { AnimationController } from './animationController.js';
import { applyAnchor, disposeObject, setModelDissolve, setModelOpacity } from './modelLoader.js';
import { buildCorrespondence, sampleModelSurface, ParticleTransitionController } from './modelParticles.js';
import { combinedScaleFactor } from './handSpatial.js';
import { TRANSITION_PHASES, TransitionController } from './transitionController.js';

function damp(current, target, lambda, delta) {
  return THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * delta));
}

// Scratch objects for the one-shot rendered-pose size calibration.
const _measureBox = new THREE.Box3();
const _measureSize = new THREE.Vector3();

function transitionPhaseActive(phase) {
  return phase === TRANSITION_PHASES.DISSOLVING ||
    phase === TRANSITION_PHASES.ENERGY_CLOUD ||
    phase === TRANSITION_PHASES.WAITING_FOR_NEXT ||
    phase === TRANSITION_PHASES.MATERIALIZING ||
    phase === TRANSITION_PHASES.SETTLING;
}

/**
 * Owns the single visible object, its hand anchor, its rotation/floating
 * animation, and the shared model-derived particle transition.
 *
 * Only one mesh is visible at a time. The particle cloud is shared, so the
 * outgoing model's surface can disintegrate in place and then morph directly
 * into the incoming model's surface.
 */
export class ObjectController {
  constructor(scene, modelLoader, settings, onAssetState) {
    this.scene = scene;
    this.modelLoader = modelLoader;
    this.settings = settings;
    this.onAssetState = onAssetState;
    this.items = new Map();
    this.errors = new Map();
    this.selectedId = 'swan';
    this.attached = false;
    this.targetPosition = new THREE.Vector3(0, 0, 0);
    // Hand-derived orientation target (radians, YXZ). Replaces the old scalar
    // banking angle and the turntable spin it used to sit next to.
    this.targetOrientation = { yaw: 0, pitch: 0, roll: 0 };
    this.userScale = settings.defaultObjectScale;
    this.velocity = 0;

    // Live hand-relative spatial inputs, pushed each frame from main.js.
    // `handLengthWorld` is the unit every ratio and offset is expressed in.
    this.handLengthWorld = HAND_SCALE.defaultHandLengthWorld;
    this.spanFactor = 1;
    this.depthFactor = 1;
    this._offsetTarget = new THREE.Vector3();

    this.transition = new TransitionController({
      disintegrateDuration: settings.disintegrateDuration,
      energyFlowDuration: settings.energyFlowDuration,
      materializeDuration: settings.materializeDuration,
      settleDuration: settings.settleDuration,
      holdDuration: settings.holdDuration,
      onPhaseChange: (phase, previous) => this.handleTransitionPhase(phase, previous),
      onMaterializeRequest: (direction) => this.materializeNext(direction),
    });

    this.transitionGroup = new THREE.Group();
    this.transitionGroup.name = 'arcane-particle-anchor';
    // Re-parented onto the live object's floatRoot (see attachCloudTo) so the
    // cloud inherits the exact spin, float and scale of the mesh it sampled.
    // Its local transform stays identity: particle positions are stored in
    // floatRoot space, so the cloud lands precisely on that mesh.
    this.cloud = new ParticleTransitionController({
      particleCount: settings.particleCount,
      personality: this.selectedId,
      atlasTexture: scene.particleAtlas,
      pixelRatio: Math.min(window.devicePixelRatio || 1, settings.maxPixelRatio),
    });
    this.transitionGroup.add(this.cloud.points);
    this.scene.interactionRoot.add(this.transitionGroup);

    // All surface data is generated once after loading. Gestures only copy
    // deterministic buffers and reorder precomputed spatial correspondences.
    this.sampleSets = new Map();
    this.baseCorrespondence = new Map();
    this.transitionSourceId = null;
    this.transitionTargetId = null;
    this._meshDissolve = -0.2;
    this._anchorLocal = new THREE.Vector3();
    this._cubeCenterLocal = new THREE.Vector3();
    this._cubeBounds = null;

    // Auto-reveal the selected object once it loads while attached/idle.
    this._pendingReveal = false;
    // Pinch-to-vanish: set on confirmed primary-hand pinch contact. While
    // active the intact mesh stays hidden and the anchor/scale are frozen;
    // the cached surface samples drive the subsequent particle dissolve.
    this.pinchVanishActive = false;
    this._pinchFrozen = false;
    // Live separation tracking for the pinch dissolve: peak ratio, when that
    // peak last grew, and when separation started. Drives plateau/timeout
    // completion so the freeze always releases (see setPinchDissolveProgress).
    this._pinchSeparation = null;
  }

  async loadAll() {
    await Promise.all(
      OBJECT_DEFINITIONS.map(async (definition) => {
        this.onAssetState?.({ id: definition.id, status: 'loading' });
        try {
          const loaded =
            definition.assets.length > 1
              ? await this.modelLoader.loadBouquet(
                  definition.assets[0],
                  definition.assets[1],
                  definition.targetSize,
                )
              : await this.modelLoader.loadSingle(definition.assets[0], definition.targetSize);

          this.createItem(definition, loaded);
          this.onAssetState?.({ id: definition.id, status: 'ready' });
        } catch (error) {
          console.warn(`Asset ${definition.id} failed to load.`, error);
          this.errors.set(definition.id, error);
          this.onAssetState?.({
            id: definition.id,
            status: 'error',
            error: error?.message ?? 'Unknown asset error',
          });
        }
      }),
    );

    this.prepareTransitionData();

    // Reveal only after all poses and correspondences exist, so the very first
    // appearance uses the same precomputed pipeline as every later transition.
    if (this.attached && this.transition.phase === TRANSITION_PHASES.IDLE) {
      this.revealCurrent();
    }

    return {
      ready: [...this.items.keys()],
      failed: [...this.errors.keys()],
    };
  }

  /** Precompute every object's posed surface samples and base correspondences. */
  prepareTransitionData() {
    for (const item of this.items.values()) {
      item.sampleSets = this.buildSampleSets(item);
      this.sampleSets.set(item.id, item.sampleSets);
    }
    for (const from of this.items.values()) {
      for (const to of this.items.values()) {
        const source = from.sampleSets[0];
        const target = to.sampleSets[0];
        if (!source || !target) continue;
        this.baseCorrespondence.set(`${from.id}->${to.id}`, buildCorrespondence(source, target));
      }
    }
  }

  poseTimesFor(item) {
    const mixer = item.animationController?.mixer;
    const action = item.animationController?.activeAction;
    const duration = action?.getClip?.()?.duration ?? 0;
    if (!mixer || !action || !Number.isFinite(duration) || duration < 0.2) return [null];
    const poseCount = Math.min(6, Math.max(2, Math.ceil(duration * 2)));
    return Array.from({ length: poseCount }, (_, index) => (duration * index) / poseCount);
  }

  buildSampleSets(item) {
    const times = this.poseTimesFor(item);
    const mixer = item.animationController?.mixer;
    const originalTime = mixer?.time ?? 0;
    const result = [];
    for (const time of times) {
      if (mixer && time !== null) mixer.setTime(time);
      item.root.updateMatrixWorld(true);
      result.push(sampleModelSurface(
        item.root,
        this.settings.particleCount,
        item.definition.particle,
        item.floatRoot,
        item.personality,
        0x9e3779b9 ^ (item.id.length * 2654435761) ^ Math.floor((time ?? 0) * 1000),
      ));
    }
    if (mixer && times.length > 1) {
      mixer.setTime(originalTime);
      item.root.updateMatrixWorld(true);
    }
    return result;
  }

  selectSampleSet(item) {
    const sets = item.sampleSets ?? [];
    if (sets.length <= 1) return sets[0] ?? null;
    const mixer = item.animationController?.mixer;
    const action = item.animationController?.activeAction;
    const duration = action?.getClip?.()?.duration ?? 0;
    if (!mixer || duration <= 0) return sets[0];
    const phase = ((mixer.time % duration) + duration) % duration / duration;
    return sets[Math.min(sets.length - 1, Math.floor(phase * sets.length))];
  }

  correspondenceFor(fromItem, toItem) {
    const source = this.selectSampleSet(fromItem) ?? fromItem.sampleSets?.[0];
    const target = this.selectSampleSet(toItem) ?? toItem.sampleSets?.[0];
    if (!source || !target) return null;
    return buildCorrespondence(source, target);
  }

  createItem(definition, loaded) {
    // Re-centre the form on its hand-contact point (feet, stem base, lower
    // body) rather than its middle, so the thumb tip can act as a real
    // contact anchor. Must happen before the model joins floatRoot, because
    // the shift is expressed in the model's parent space.
    applyAnchor(loaded.root, definition.anchorNorm);
    loaded.root.updateMatrixWorld(true);

    const bounds = new THREE.Box3().setFromObject(loaded.root);
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    // The single dimension each model's `sizeRatio` is expressed against:
    // height for the standing forms, wingspan for the dragon.
    const measureAxis = definition.measure === 'x' ? 'x' : 'y';
    const baseMeasure = Math.max(size[measureAxis] ?? 0, 0.001);

    const contactOffset = new THREE.Vector3(
      definition.contactOffset?.x ?? 0,
      definition.contactOffset?.y ?? 0,
      definition.contactOffset?.z ?? 0,
    );

    const anchor = new THREE.Group();
    anchor.name = `${definition.id}-anchor`;
    // YXZ so yaw (hand aim) is applied first, then pitch, then roll — the
    // order that keeps a standing form upright while it turns to follow.
    anchor.rotation.order = 'YXZ';
    const floatRoot = new THREE.Group();
    floatRoot.name = `${definition.id}-float-root`;
    floatRoot.add(loaded.root);

    // No per-object aura sprite. A large additive disc under the form is what
    // crossed the bloom threshold together with the transition particles and
    // turned the dissolve into a full-screen white fog. The forms stay lit by
    // the scene lights only; the reference has no glow halo either.
    anchor.add(floatRoot);

    const item = {
      id: definition.id,
      definition,
      anchor,
      floatRoot,
      root: loaded.root,
      fadeRoot: loaded.root,
      animations: loaded.animations,
      personality: definition.personality,
      // Same material read as the form, never a neon accent. A fully
      // saturated aura edge turned every erosion hole into an electric cyan
      // rim on the white swan.
      dissolveColor: new THREE.Color(definition.aura).lerp(new THREE.Color(0xfff1e6), 0.75),
      opacity: 0,
      targetOpacity: 0,
      entrance: 0,
      worldPosition: new THREE.Vector3(0, 0, 0),
      targetWorldPosition: new THREE.Vector3(0, 0, 0),
      // Where the contact point rests relative to the thumb tip, in HAND
      // LENGTHS. Multiplied by the live hand length every frame.
      contactOffset,
      offsetCurrent: contactOffset.clone(),
      baseMeasure,
      baseCalibrated: false,
      placementScale: 1,
      orientation: { yaw: 0, pitch: 0, roll: 0 },
    };

    item.animationController = new AnimationController(item);
    anchor.visible = false;
    this.scene.interactionRoot.add(anchor);
    this.items.set(definition.id, item);
  }

  select(id) {
    if (!OBJECT_DEFINITIONS.some((definition) => definition.id === id)) return false;
    if (id === this.selectedId) return true;

    this.cloud.finish();
    this._clearPinch();
    this.transition.switchImmediate();

    const previous = this.items.get(this.selectedId);
    if (previous) {
      previous.targetOpacity = 0;
      previous.opacity = 0;
      setModelOpacity(previous.fadeRoot, 0);
      previous.anchor.visible = false;
    }

    this.selectedId = id;

    const next = this.items.get(id);
    if (next) {
      // Keep the (currently hidden) cloud parented to the selected object so
      // the invariant "cloud lives under the selected floatRoot" always holds.
      this.attachCloudTo(next);
      next.targetOpacity = this.attached ? 1 : 0;
      next.opacity = next.targetOpacity;
      next.anchor.visible = next.targetOpacity > 0;
      // Appear at the current interaction point instead of drifting in from
      // wherever this object was last left.
      next.worldPosition.copy(this.targetPosition);
      next.targetWorldPosition.copy(this.targetPosition);
      // The offset is in hand lengths, so it must be scaled by the live hand
      // length before it can be added to a world-space anchor position.
      this._offsetTarget.copy(next.contactOffset).multiplyScalar(this.handLengthWorld);
      next.offsetCurrent.copy(this._offsetTarget);
      next.anchor.position.copy(this.targetPosition).add(next.offsetCurrent);
      next.orientation.yaw = this.targetOrientation.yaw;
      next.orientation.pitch = this.targetOrientation.pitch;
      next.orientation.roll = this.targetOrientation.roll;
      next.anchor.rotation.set(
        this.targetOrientation.pitch,
        this.targetOrientation.yaw,
        this.targetOrientation.roll,
      );
      // A directly selected, already-visible object is fully interactive:
      // move to ACTIVE so open-palm dissolve can start immediately.
      if (this.attached) this.transition.present();
    }
    return true;
  }

  /** Open palm: break the active model into its precomputed surface samples. */
  startDisintegration({ autoMaterialize = false, direction = 1, eventMeta = null } = {}) {
    const item = this.items.get(this.selectedId);
    if (!item) return false;
    const source = this.selectSampleSet(item) ?? item.sampleSets?.[0];
    if (!this.cloud.setSource(source)) return false;

    const nextId = this.findNextReadyId(direction);
    const next = nextId ? this.items.get(nextId) : null;
    const target = next ? this.correspondenceFor(item, next) : null;
    if (target) this.cloud.setTarget(target);
    this.transitionSourceId = item.id;
    this.transitionTargetId = next?.id ?? null;
    this._partialDissolve = -0.2;

    return this.transition.requestDissolve({ autoMaterialize, direction, eventMeta });
  }

  get pinchFrozen() {
    return this._pinchFrozen;
  }

  /** True when a confirmed pinch may vanish the intact active form now. */
  canPinchVanish() {
    const item = this.items.get(this.selectedId);
    return Boolean(
      item
      && !this.pinchVanishActive
      && this.attached
      && this.transition.phase === TRANSITION_PHASES.ACTIVE
      && item.opacity > 0.5,
    );
  }

  /**
   * Stage A: thumb and index met. Hide the intact mesh instantly, freeze anchor,
   * cache the current surface samples, and record the cube's starting scale
   * so separation can grow it from that volume.
   */
  vanishForPinch() {
    if (!this.canPinchVanish()) return false;
    const item = this.items.get(this.selectedId);
    const source = this.selectSampleSet(item) ?? item.sampleSets?.[0];
    if (source) this.cloud.setSource(source);
    item.pinchVanished = true;
    item.opacity = 0;
    setModelOpacity(item.fadeRoot, 0);
    item.fadeRoot.visible = false;
    this.cloud.finish();
    this.cloud.setVisible(false);
    this.cloud.hideUnreleased = true;
    this.pinchVanishActive = true;
    this._pinchFrozen = true;
    // Remember the current anchor scale so separation grows from that volume.
    this._pinchInitialScale = item.anchor.scale.clone();
    return true;
  }

  /**
   * Stage B: fingers began separating. Release the cached-surface particles
   * through the existing dissolve FSM (mesh stays hidden throughout); the
   * cloud then waits for the secondary fist like an open-palm dissolve.
   */
  beginPinchDissolve(eventMeta = null) {
    if (!this.pinchVanishActive) return false;
    const started = this.startDisintegration({ autoMaterialize: false, eventMeta });
    if (started) {
      // Freeze the FSM clock: from here the user's finger separation, not a
      // timer, drives dissolve progress (see setPinchDissolveProgress).
      this.transition.debugSeek(TRANSITION_PHASES.DISSOLVING, 0);
      const now = performance.now();
      this._pinchSeparation = {
        startedAt: now,
        peakRatio: this.settings.pinchVanishReleaseRatio ?? 0.33,
        peakAt: now,
        lastRatio: null,
      };
    }
    return started;
  }

  /**
   * Release the separation-driven freeze at the end of the dissolve. The FSM
   * then advances into the energy cloud on its own update, and any queued
   * fist is honoured. Without this the app can never leave a stalled pinch.
   */
  _completePinchDissolve() {
    if (this.transition.phase !== TRANSITION_PHASES.DISSOLVING) return false;
    this.transition.elapsed = this.transition.disintegrateDuration;
    this.transition.frozen = false;
    this._pinchSeparation = null;
    return true;
  }

  /**
   * Separation completion that does not depend on an absolute hand opening.
   * Runs every frame (even with no hand in view, so a dropout cannot strand
   * the freeze): finish when the opening has stopped growing for a beat, or
   * when the separation has simply gone on long enough.
   */
  _updatePinchSeparation(now = performance.now()) {
    const separation = this._pinchSeparation;
    if (!separation || !this.pinchVanishActive) return;
    if (this.transition.phase !== TRANSITION_PHASES.DISSOLVING || !this.transition.frozen) return;
    const releaseRatio = this.settings.pinchVanishReleaseRatio ?? 0.33;
    const plateauMs = this.settings.pinchSeparationPlateauMs ?? 280;
    const maxMs = this.settings.pinchSeparationMaxMs ?? 2200;
    const opened = (separation.lastRatio ?? 0) >= releaseRatio;
    const plateaued = opened && now - separation.peakAt >= plateauMs;
    const timedOut = now - separation.startedAt >= maxMs;
    if (plateaued || timedOut) this._completePinchDissolve();
  }

  /**
   * Drive the pinch dissolve from live fingertip separation. Progress maps
   * releaseRatio -> fullRatio; at full separation the FSM is released at
   * its end so it advances into the energy cloud on the next update.
   */
  setPinchDissolveProgress(ratio) {
    if (!this.pinchVanishActive || this.transition.phase !== TRANSITION_PHASES.DISSOLVING) return;
    if (!Number.isFinite(ratio)) return;
    const from = this.settings.pinchVanishReleaseRatio ?? 0.33;
    const to = this.settings.pinchVanishFullRatio ?? 0.85;
    const t = THREE.MathUtils.clamp((ratio - from) / Math.max(to - from, 0.001), 0, 1);
    // Map separation onto the scatter-release field: at the release ratio a
    // sparse uniform fraction of fragments has shed over the whole former
    // silhouette; full separation releases all of them. (Particle update
    // multiplies FSM progress by 1.25 in pinch mode, hence the division.)
    // Compressed curve: first separation already sheds a visible sparse
    // fraction (no dead zone); release then grows sub-linearly so mid-
    // separation does not pop. Full separation completes.
    const separation = this._pinchSeparation;
    if (separation) {
      const now = performance.now();
      separation.lastRatio = ratio;
      // Only a genuine further opening resets the plateau clock; landmark
      // jitter around a held position must not postpone completion forever.
      if (ratio > separation.peakRatio + 0.012) {
        separation.peakRatio = ratio;
        separation.peakAt = now;
      }
    }
    const dissolveTarget = 0.05 + 0.95 * Math.pow(t, 0.8);
    const progress = Math.min(1, dissolveTarget / 1.25);
    if (t >= 1) {
      this._completePinchDissolve();
    } else {
      this.transition.debugSeek(TRANSITION_PHASES.DISSOLVING, progress);
    }
  }

  _clearPinch() {
    this.transition.debugUnfreeze();
    this.cloud.hideUnreleased = false;
    this.pinchVanishActive = false;
    this._pinchFrozen = false;
    this._pinchSeparation = null;
    for (const item of this.items.values()) {
      if (item.pinchVanished) {
        item.pinchVanished = false;
        item.fadeRoot.visible = true;
      }
    }
  }

  /**
   * Closed fist entry point used by gesture events.
   *
   * During DISSOLVING the request must be recorded by the FSM instead of being
   * dropped by materializeNext()'s phase guard. Otherwise a deliberate fist is
   * lost and the user has to repeat it.
   */
  requestMaterialization(direction = 1, eventMeta = null) {
    // A secondary fist must also work while the primary pinch is still HELD
    // (contact latched, no separation yet). Otherwise the cube stays empty
    // with no gesture left that can bring a form back.
    if (this.pinchVanishActive && this.transition.phase === TRANSITION_PHASES.ACTIVE) {
      if (!this.beginPinchDissolve(eventMeta)) return false;
      this._completePinchDissolve();
      return this.transition.requestMaterialize(direction, eventMeta);
    }
    if (this.transition.phase === TRANSITION_PHASES.DISSOLVING) {
      // A fist during a finger-driven pinch dissolve is an explicit "move
      // on": release the freeze so the queued request can actually run.
      if (this.pinchVanishActive) this._completePinchDissolve();
      return this.transition.requestMaterialize(direction, eventMeta);
    }
    return this.materializeNext(direction, eventMeta);
  }

  /** Closed fist: morph the waiting particles into the next model. */
  materializeNext(direction = 1, eventMeta = null) {
    if (this.transition.phase !== TRANSITION_PHASES.PARTICLE_CLOUD && this.transition.phase !== TRANSITION_PHASES.WAITING_FOR_NEXT) return false;
    const nextId = this.findNextReadyId(direction);
    if (!nextId) return false;

    const previous = this.items.get(this.selectedId);
    const next = this.items.get(nextId);
    this._clearPinch();
    if (previous) {
      previous.targetOpacity = 0;
      previous.opacity = 0;
      setModelOpacity(previous.fadeRoot, 0);
      previous.anchor.visible = false;
    }

    this.selectedId = nextId;
    this.transitionTargetId = nextId;
    if (previous && next) {
      const target = this.correspondenceFor(previous, next);
      if (target) this.cloud.setTarget(target);
    }

    // The next object materializes in the exact space the outgoing one
    // occupied: copy its anchor, float and spin state across so the particle
    // cloud — re-parented onto the incoming floatRoot — does not jump.
    if (previous && next) {
      next.anchor.position.copy(previous.anchor.position);
      next.anchor.quaternion.copy(previous.anchor.quaternion);
      next.anchor.scale.copy(previous.anchor.scale);
      next.worldPosition.copy(previous.worldPosition);
      next.targetWorldPosition.copy(previous.targetWorldPosition);
      // Carry the damped hand orientation across so the incoming form keeps
      // facing where the outgoing one faced — no snap during materialize.
      next.orientation.yaw = previous.orientation.yaw;
      next.orientation.pitch = previous.orientation.pitch;
      next.orientation.roll = previous.orientation.roll;
      next.velocity = previous.velocity;
      next.entrance = previous.entrance;
      next.floatRoot.position.copy(previous.floatRoot.position);
      next.floatRoot.quaternion.copy(previous.floatRoot.quaternion);
      next.floatRoot.scale.copy(previous.floatRoot.scale);
      next.animationController.rotationAngle = previous.animationController.rotationAngle;
      // The cloud must not jump when two profiles use different offsets; the
      // incoming offset eases in during the settle phase instead.
      next.offsetCurrent.copy(previous.offsetCurrent);
      next.anchor.updateMatrixWorld(true);
    }

    return this.transition.requestMaterialize(direction, eventMeta);
  }

  /** First appearance: reconstruct the selected model out of particles. */
  revealCurrent() {
    const item = this.items.get(this.selectedId);
    if (!item) return false;

    const samples = this.selectSampleSet(item) ?? item.sampleSets?.[0];
    if (!this.cloud.setSource(samples)) return false;
    this.cloud.setTarget(samples);
    this.transitionSourceId = item.id;
    this.transitionTargetId = item.id;
    // Initial summon is mesh-led (reference: fully formed within ~250ms);
    // later materializations are particle-led with the mesh resolving last.
    this._initialReveal = true;

    return this.transition.reveal();
  }

  /** Return to camera idle: hide every form and clear the animation sub-FSM. */
  reset() {
    this.cloud.finish();
    this._clearPinch();
    this.transition.reset();
    this.selectedId = OBJECT_DEFINITIONS[0].id;
    this.attached = false;
    this.transitionSourceId = null;
    this.transitionTargetId = null;
    this._meshDissolve = -0.2;
    this._partialDissolve = -0.2;
    for (const item of this.items.values()) {
      item.opacity = 0;
      item.targetOpacity = 0;
      item.entrance = 0;
      item.anchor.visible = false;
      setModelOpacity(item.fadeRoot, 0);
      setModelDissolve(item.fadeRoot, { amount: -0.2, shimmer: 0, referenceRoot: item.floatRoot });
    }
  }

  advance(direction = 1) {
    if (this.transition.phase === TRANSITION_PHASES.IDLE) {
      if (!this.cloud.hasSource) {
        return this.revealCurrent();
      }
      return this.startDisintegration({ autoMaterialize: true, direction });
    }
    // An ACTIVE form is the normal manual-navigation state: keyboard and
    // hidden-panel controls must dissolve it just like an open palm does.
    if (this.transition.phase === TRANSITION_PHASES.ACTIVE) {
      return this.startDisintegration({ autoMaterialize: true, direction });
    }
    if (
      this.transition.phase === TRANSITION_PHASES.PARTICLE_CLOUD ||
      this.transition.phase === TRANSITION_PHASES.WAITING_FOR_NEXT
    ) {
      return this.materializeNext(direction);
    }
    return false;
  }

  findNextReadyId(direction) {
    let candidate = this.selectedId;
    for (let attempt = 0; attempt < OBJECT_DEFINITIONS.length; attempt += 1) {
      candidate = nextObjectId(candidate, direction);
      if (this.items.has(candidate)) return candidate;
    }
    return null;
  }

  handleTransitionPhase(phase, previous) {
    const item = this.items.get(this.selectedId);
    if (!item) return;

    if (phase === TRANSITION_PHASES.MATERIALIZING) {
      const samples = this.selectSampleSet(item) ?? item.sampleSets?.[0];
      if (!this.cloud.hasSource && samples) this.cloud.setSource(samples);
      if (samples && (!previous || previous === TRANSITION_PHASES.IDLE)) this.cloud.setTarget(samples);
      this.cloud.setPersonality(item.personality);
      this.attachCloudTo(item);
      item.opacity = 0;
      item.targetOpacity = 0;
      item.anchor.visible = true;
      this.cloud.beginMaterialize();
      return;
    }

    if (phase === TRANSITION_PHASES.SETTLING) {
      this._initialReveal = false;
      this.cloud.beginSettle();
      return;
    }

    if (phase === TRANSITION_PHASES.DISSOLVING) {
      item.targetOpacity = 0;
      item.opacity = 1;
      item.anchor.visible = true;
      this.cloud.setPersonality(item.personality);
      this.attachCloudTo(item);
      this.cloud.beginDisintegrate();
      return;
    }

    if (phase === TRANSITION_PHASES.ENERGY_CLOUD) {
      // No ripple ring here. The reference transition is the form's own
      // material, not an expanding UI circle; a detached teal ring also bled
      // outside the cube for the whole materialize phase.
      item.opacity = 0;
      item.targetOpacity = 0;
      this.cloud.beginFlow();
      return;
    }

    if (phase === TRANSITION_PHASES.ACTIVE) {
      this.cloud.finish();
      this._meshDissolve = -0.2;
      this._partialDissolve = -0.2;
      setModelDissolve(item.fadeRoot, { amount: -0.2, shimmer: 0, referenceRoot: item.floatRoot });
      item.targetOpacity = this.attached ? 1 : 0;
      item.opacity = item.targetOpacity;
      item.anchor.visible = item.targetOpacity > 0;
      return;
    }

    if (phase === TRANSITION_PHASES.WAITING_FOR_NEXT && this.transition.autoMaterialize) {
      this.materializeNext(this.transition.direction);
    }
  }

  /**
   * Re-parent the shared particle cloud under an object's floatRoot.
   *
   * Particle positions are sampled in floatRoot space, so with an identity
   * local transform the cloud inherits that object's spin, float and scale
   * exactly — it tracks the mesh it was sampled from instead of lagging
   * behind in world space.
   */
  attachCloudTo(item) {
    const group = this.transitionGroup;
    if (group.parent !== item.floatRoot) {
      item.floatRoot.add(group);
    }
    group.position.set(0, 0, 0);
    group.quaternion.identity();
    group.scale.set(1, 1, 1);
    group.updateMatrix();
  }

  setAttached(attached) {
    if (this.attached === attached) return;
    this.attached = attached;

    if (attached && this.transition.phase === TRANSITION_PHASES.IDLE) {
      this.revealCurrent();
      return;
    }

    const selected = this.items.get(this.selectedId);
    if (selected && this.transition.phase === TRANSITION_PHASES.ACTIVE) {
      selected.targetOpacity = attached ? 1 : 0;
      if (attached) selected.anchor.visible = true;
    }
  }

  /**
   * Push the hand-derived pose target.
   *
   * `orientation` is either an object {yaw, pitch, roll} in radians (the
   * normal path from main.js) or a plain number, treated as a legacy roll
   * for callers that only have a tilt scalar.
   */
  setPose(worldPosition, orientation = null) {
    this.targetPosition.copy(worldPosition);
    if (orientation && typeof orientation === 'object') {
      this.targetOrientation.yaw = Number.isFinite(orientation.yaw) ? orientation.yaw : 0;
      this.targetOrientation.pitch = Number.isFinite(orientation.pitch) ? orientation.pitch : 0;
      this.targetOrientation.roll = Number.isFinite(orientation.roll) ? orientation.roll : 0;
    } else if (Number.isFinite(orientation)) {
      this.targetOrientation.yaw = 0;
      this.targetOrientation.pitch = 0;
      this.targetOrientation.roll = orientation;
    }
  }

  /**
   * Push the live hand-relative spatial inputs: the projected hand length
   * (the unit every ratio and offset is expressed in) plus the span/depth
   * scale factors around their activation baselines.
   */
  setSpatial({ handLengthWorld, spanFactor, depthFactor } = {}) {
    if (Number.isFinite(handLengthWorld) && handLengthWorld > 0) {
      this.handLengthWorld = handLengthWorld;
    }
    if (Number.isFinite(spanFactor)) this.spanFactor = spanFactor;
    if (Number.isFinite(depthFactor)) this.depthFactor = depthFactor;
  }

  setScale(scale) {
    this.userScale = THREE.MathUtils.clamp(
      scale,
      this.settings.minObjectScale,
      this.settings.maxObjectScale,
    );
  }

  update(delta, elapsed, wallDelta = delta) {
    // A stalled pinch separation must release before the FSM update, so the
    // phase can advance in this same frame.
    this._updatePinchSeparation();
    // Transition phases are specified in wall-clock seconds, so they use the
    // same real-time step as the rotation instead of a frame-limited delta.
    this.transition.update(wallDelta);
    const selected = this.items.get(this.selectedId);
    const phase = this.transition.phase;
    const progress = this.transition.progress;

    if (selected && !this._pinchFrozen && (this.attached || phase !== TRANSITION_PHASES.IDLE)) {
      selected.targetWorldPosition.copy(this.targetPosition);
    }

    for (const item of this.items.values()) {
      const isSelected = item.id === this.selectedId;

      // The mesh keeps its PBR opacity while a shader-driven erosion front
      // progressively removes real fragments in sync with particle release.
      let dissolveAmount = -0.2;
      let shimmer = 0;
      let dissolveColor = item.dissolveColor ?? item.definition.aura;
      if (isSelected && item.pinchVanished && phase === TRANSITION_PHASES.DISSOLVING) {
        // Pinch dissolve: the intact mesh was already hidden at contact and
        // stays hidden; only the cached-surface particles are released.
        // As the cube grows, the particles visibly fill it.
        item.opacity = 0;
        // The dissolve progresses as a fraction of finger separation (0-1).
        // At release ratio (~0.33), ~15% has released; at full (~0.85), 100%.
        const t = this._pinchSeparation?.lastRatio ? THREE.MathUtils.clamp((this._pinchSeparation.lastRatio - 0.33) / 0.52, 0, 1) : 0;
        dissolveAmount = -0.2 + Math.pow(t, 0.85) * 1.5;
        this._partialDissolve = dissolveAmount;
      } else if (isSelected && phase === TRANSITION_PHASES.DISSOLVING) {
        // Erosion alone revealed the model's own white backfaces through every
        // hole, so the silhouette looked untouched. Fading the mesh in step
        // with the erosion front lets the surface genuinely give way to the
        // particle cloud, but the fade lags the first third so thin features
        // (the swan's neck) are still held together while the body opens up.
        // Reference tempo: form loss spread evenly across the whole
        // dissolve. Erosion begins visibly by ~15% and the mesh trades
        // place with the particle cloud gradually until ~95% - the old
        // pow(0.9) amount + concentrated threshold band collapsed the
        // silhouette between 35-50% in one cliff.
        // Uniform opacity trade: the whole form (neck/head included) fades
        // evenly into its particle cloud. Threshold-front erosion alone
        // severed the neck in one step because the neck sits inside one
        // noise cell - uniform opacity can never decapitate.
        // Linear trade: no plateau, no cliff - every 15% of progress the
        // mesh gives up the same share of form to the particle cloud.
        // Perceptual fade: perceived solidity drops faster than linear
        // alpha, so a power curve keeps the visible trade even (mesh
        // ghosting out gradually while particles take over) instead of
        // holding solid then vanishing at the tail.
        item.opacity = Math.pow(Math.max(0, 1 - progress), 2.2);
        // Spread the erosion front through the measured threshold band
        // (p10 0.31 / median 0.41 / p90 0.63): a near-linear amount sweep
        // crosses the whole band in mid-progress and decapitates the form;
        // this compressed ramp removes a roughly even fraction throughout.
        // Light erosion only (holes appear late and sparse); opacity above
        // does the form->smoke trade evenly across the whole dissolve.
        dissolveAmount = -0.05 + Math.pow(progress, 1.2) * 0.55;
        shimmer = 1 - THREE.MathUtils.smoothstep(progress, 0, 0.24);
        this._partialDissolve = dissolveAmount;
      } else if (
        isSelected &&
        (phase === TRANSITION_PHASES.ENERGY_CLOUD ||
          phase === TRANSITION_PHASES.WAITING_FOR_NEXT)
      ) {
        // When a fist arrives mid-erosion the FSM hands off early. Keep the
        // mesh at its current erosion instead of popping to fully gone.
        const carry = this.transition.earlyHandoff;
        const partial = this._partialDissolve ?? -0.2;
        dissolveAmount = carry ? Math.min(1.25, partial + progress * 0.3) : 1.25;
        item.opacity = item.pinchVanished ? 0 : carry ? Math.max(0, 1 - progress * 1.15) : 0;
      } else if (isSelected && phase === TRANSITION_PHASES.MATERIALIZING) {
        // Reverse erosion follows the converging particles; opacity only
        // completes the last few percent once the surface has resolved.
        // Resolve the surface early: at 35% the erosion is nearly gone and the
        // mesh is half opaque, so the head reads as a solid form rather than a
        // hollow shell with particles bursting out of it.
        // The mesh resolves LAST: particles carry the incoming silhouette
        // (converging + colour-shifted) while the GLB stays a ghost, only
        // becoming solid as the field settles onto its surface. No pop-in
        // behind the cloud.
        // Keep erosion near-zero during assembly: discarding front
        // fragments revealed dark unlit backfaces (black ghost at 60%).
        // Uniform opacity fade alone ghosts the mesh in cleanly.
        dissolveAmount = this._initialReveal
          ? 1.25 - Math.pow(progress, 0.35) * 1.5
          : 1.25 - Math.pow(progress, 0.45) * 1.5;
        item.opacity = this._initialReveal
          ? THREE.MathUtils.smoothstep(progress, 0.05, 0.55)
          // The incoming mesh is the LAST thing to resolve: the grain field
          // has already converged onto its surface (rev ~1 by ~70%), so the
          // form is visibly assembled by the particles rather than fading in
          // independently behind them.
          : THREE.MathUtils.smoothstep(progress, 0.72, 0.995);
        shimmer = (1 - THREE.MathUtils.smoothstep(progress, 0, 0.3)) * 0.35;
        dissolveColor = this.items.get(this.transitionTargetId ?? this.selectedId)?.definition.aura ?? dissolveColor;
      } else if (isSelected && phase === TRANSITION_PHASES.SETTLING) {
        item.opacity = 1;
      } else if (item.pinchVanished) {
        item.opacity = 0;
      } else {
        const opacityLambda = item.targetOpacity > item.opacity ? 7.5 : 4.6;
        item.opacity = damp(item.opacity, item.targetOpacity, opacityLambda, delta);
      }
      if (isSelected && (phase === TRANSITION_PHASES.DISSOLVING || phase === TRANSITION_PHASES.MATERIALIZING)) {
        this._meshDissolve = dissolveAmount;
      }

      setModelOpacity(item.fadeRoot, item.opacity);
      setModelDissolve(item.fadeRoot, {
        amount: dissolveAmount,
        shimmer,
        time: elapsed,
        color: dissolveColor,
        seed: 13 + item.id.length,
        referenceRoot: item.floatRoot,
      });
      item.entrance = damp(
        item.entrance,
        isSelected && this.attached ? 1 : 0,
        7.2,
        delta,
      );

      // Phases where the selected anchor must stay visible: the mesh fades
      // out but the particle cloud (a child of the anchor) keeps rendering.
      const transitionVisible =
        isSelected &&
        (phase === TRANSITION_PHASES.DISSOLVING ||
          phase === TRANSITION_PHASES.ENERGY_CLOUD ||
          phase === TRANSITION_PHASES.WAITING_FOR_NEXT ||
          phase === TRANSITION_PHASES.MATERIALIZING ||
          phase === TRANSITION_PHASES.SETTLING);
      // A pinch-vanished anchor only stays alive for the SELECTED form (its
      // particle cloud is a child of that anchor). A non-selected pinched
      // item must NOT remain visible as residue of a previous interaction.
      const pinchedResidueAllowed = isSelected && item.pinchVanished;
      item.anchor.visible = transitionVisible || item.opacity > 0.002 || pinchedResidueAllowed;
      if (!pinchedResidueAllowed && item.pinchVanished) {
        item.anchor.visible = false;
        item.fadeRoot.visible = false;
      }
      if (!isSelected && item.pinchVanished) {
        item.opacity = 0;
        item.targetOpacity = 0;
      }

      if (isSelected && (this.attached || transitionVisible)) {
        const previousX = item.worldPosition.x;
        const previousY = item.worldPosition.y;
        // Tight follow: the old 8.5/s lambda added ~118 ms on top of the
        // anchor filter, which is why the form visibly trailed the palm.
        const follow = INTERACTION.anchorFollowLambda ?? 34;
        item.worldPosition.x = damp(item.worldPosition.x, item.targetWorldPosition.x, follow, delta);
        item.worldPosition.y = damp(item.worldPosition.y, item.targetWorldPosition.y, follow, delta);
        item.worldPosition.z = damp(item.worldPosition.z, item.targetWorldPosition.z, follow, delta);

        // Hand-derived orientation, damped per axis so landmark jitter never
        // reaches the mesh. Applied as a YXZ euler: yaw leads, then pitch,
        // then roll — the order that keeps a standing form upright while it
        // turns to follow the hand. No turntable: this is the only yaw.
        item.orientation.yaw = damp(item.orientation.yaw, this.targetOrientation.yaw, 8, delta);
        item.orientation.pitch = damp(item.orientation.pitch, this.targetOrientation.pitch, 8, delta);
        item.orientation.roll = damp(item.orientation.roll, this.targetOrientation.roll, 8, delta);
        item.anchor.rotation.set(
          item.orientation.pitch,
          item.orientation.yaw,
          item.orientation.roll,
        );

        if (delta > 0) {
          const movement = Math.hypot(
            item.worldPosition.x - previousX,
            item.worldPosition.y - previousY,
          );
          const speed = movement / delta;
          if (Number.isFinite(speed)) {
            const currentVelocity = Number.isFinite(item.velocity) ? item.velocity : 0;
            item.velocity = damp(currentVelocity, Math.min(speed, 200), 4.5, delta);
          }
        }

        // Per-model contact offsets are expressed in HAND LENGTHS, so they
        // are scaled by the live hand length before easing — each form keeps
        // its own relationship to the thumb tip at any camera distance, and
        // the ease prevents a visible jump when the profile changes mid-
        // transition.
        this._offsetTarget.copy(item.contactOffset).multiplyScalar(this.handLengthWorld);
        item.offsetCurrent.x = damp(item.offsetCurrent.x, this._offsetTarget.x, 5, delta);
        item.offsetCurrent.y = damp(item.offsetCurrent.y, this._offsetTarget.y, 5, delta);
        item.offsetCurrent.z = damp(item.offsetCurrent.z, this._offsetTarget.z, 5, delta);
        item.anchor.position.copy(item.worldPosition).add(item.offsetCurrent);
      } else if (!isSelected && item.opacity > 0.002) {
        item.worldPosition.y += delta * 0.12;
        item.anchor.position.copy(item.worldPosition);
      }

      // Scale = userScale × per-model sizeRatio in hand lengths × continuous
      // span factor (per-model multiplier) × depth factor × transition pop.
      // Everything except the transition pop is hand-relative: the form's
      // measured size stays a fixed multiple of the viewer's hand length.
      //
      // One-shot rendered-pose calibration: the load-time bounds are the
      // bind pose, but the form actually renders in its clip + idle pose,
      // which is a few percent larger (up to ~10% for the dragon's flying
      // clip). Re-measuring once the form is fully eased in makes
      // `sizeRatio` mean "RENDERED size in hand lengths" — exactly what the
      // per-model profiles in the spec describe — instead of silently
      // overshooting them.
      if (!item.baseCalibrated && isSelected && item.entrance > 0.95) {
        item.anchor.updateMatrixWorld(true);
        const poseSize = _measureBox.setFromObject(item.root).getSize(_measureSize);
        const axis = item.definition.measure === 'x' ? 'x' : 'y';
        const poseMeasure = poseSize[axis] / Math.max(item.anchor.scale.x, 0.001);
        if (Number.isFinite(poseMeasure) && poseMeasure > 0.01) {
          item.baseMeasure = poseMeasure;
          item.baseCalibrated = true;
        }
      }
      const transitionScale = 0.74 + item.entrance * 0.26;
      const spanEffective =
        1 + (this.spanFactor - 1) * (item.definition.spanMultiplier ?? 1);
      // Shared envelope: the two hand inputs combine, then get clamped so no
      // form leaves the calibrated spatial region the reference establishes.
      const userFactor = combinedScaleFactor(spanEffective, this.depthFactor, {
        min: HAND_SCALE.scaleFactorMin,
        max: HAND_SCALE.scaleFactorMax,
      });
      const sizeTerm =
        ((item.definition.sizeRatio ?? 1) * this.handLengthWorld) / item.baseMeasure;
      const desiredScale = THREE.MathUtils.clamp(
        this.userScale *
          item.placementScale *
          sizeTerm *
          userFactor *
          transitionScale,
        HAND_SCALE.scaleMin,
        HAND_SCALE.scaleMax,
      );
      const currentScale = item.anchor.scale.x || desiredScale;
      const nextScale = damp(currentScale, desiredScale, 8, delta);
      if (!(isSelected && this._pinchFrozen)) item.anchor.scale.setScalar(nextScale);

      // During a pinch-to-vanish, the cube AND the anchor scale grow/shrink
      // directly with the finger separation. The mesh stays hidden (opacity 0),
      // but the wireframe and particle field volume respond to each pixel of
      // movement between thumb tip 4 and index tip 8.
      if (isSelected && this.pinchVanishActive && this._pinchSeparation) {
        const startScale = this._pinchInitialScale?.x || selected?.anchor.scale.x || 1;
        const separationProgress = Math.min(1, this._pinchSeparation.lastRatio / (this.settings.pinchVanishFullRatio ?? 0.85));
        const scaleChange = THREE.MathUtils.lerp(0.3, 1.15, separationProgress); // shrink at first then grow
        const pinchScale = startScale * scaleChange;
        item.anchor.scale.setScalar(pinchScale);
      }

      item.animationController.update(elapsed, delta, {
        velocity: item.velocity,
        wallDelta,
      });
    }

    // The primary hand anchor subtly steers the field, expressed in the same
    // floatRoot space as the precomputed particle positions.
    this._cubeBounds = null;
    if (selected && (this.attached || transitionPhaseActive(phase))) {
      selected.floatRoot.updateMatrixWorld(true);
      this._anchorLocal.copy(this.targetPosition);
      selected.floatRoot.worldToLocal(this._anchorLocal);
      // Cube volume in the same local space, so expanding smoke is clamped
      // to the actual wireframe faces (the cube centre is offset up-right
      // of the hand contact point, not centred on the object).
      const offset = HAND_SCALE.cuboidCenterOffset;
      this._cubeCenterLocal.copy(this.targetPosition);
      this._cubeCenterLocal.x += offset.x * this.handLengthWorld;
      this._cubeCenterLocal.y += offset.y * this.handLengthWorld;
      selected.floatRoot.worldToLocal(this._cubeCenterLocal);
      const invScale = 1 / Math.max(selected.anchor.scale.x, 0.001);
      this._cubeBounds = {
        cx: this._cubeCenterLocal.x,
        cy: this._cubeCenterLocal.y,
        cz: this._cubeCenterLocal.z,
        hx: (HAND_SCALE.cuboidWidthMul * this.handLengthWorld * 0.5) * invScale,
        hy: (HAND_SCALE.cuboidHeightMul * this.handLengthWorld * 0.5) * invScale,
        hz: (HAND_SCALE.cuboidDepthMul * this.handLengthWorld * 0.5) * invScale,
      };
    } else {
      this._anchorLocal.set(0, 0, 0);
    }

    if (phase === TRANSITION_PHASES.DISSOLVING) {
      this.cloud.update('disintegrate', progress, elapsed, wallDelta, this._anchorLocal, this._cubeBounds);
    } else if (phase === TRANSITION_PHASES.ENERGY_CLOUD) {
      this.cloud.update('flow', progress, elapsed, wallDelta, this._anchorLocal, this._cubeBounds);
    } else if (phase === TRANSITION_PHASES.WAITING_FOR_NEXT) {
      this.cloud.update('hold', 0, elapsed, wallDelta, this._anchorLocal, this._cubeBounds);
    } else if (phase === TRANSITION_PHASES.MATERIALIZING) {
      this.cloud.update('materialize', progress, elapsed, wallDelta, this._anchorLocal, this._cubeBounds);
    } else if (phase === TRANSITION_PHASES.SETTLING) {
      this.cloud.update('settle', progress, elapsed, wallDelta, this._anchorLocal);
    }

    const selectedDefinition = OBJECT_DEFINITIONS.find((definition) => definition.id === this.selectedId);
    if (selectedDefinition) {
      this.scene.setAuraColor(selectedDefinition.aura, selected?.opacity ?? 0);
    }
  }

  get selectedItem() {
    return this.items.get(this.selectedId);
  }

  getSelectedId() {
    return this.selectedId;
  }

  getTransitionState() {
    const sampleCounts = {};
    for (const [id, sets] of this.sampleSets) sampleCounts[id] = sets.length;
    return {
      phase: this.transition.phase,
      progress: +this.transition.progress.toFixed(4),
      energy: +this.transition.energy.toFixed(4),
      sourceId: this.transitionSourceId,
      targetId: this.transitionTargetId,
      meshDissolve: +this._meshDissolve.toFixed(4),
      particles: this.cloud.getStats(),
      pinchVanishActive: this.pinchVanishActive,
      pinchFrozen: this._pinchFrozen,
      precomputed: {
        objects: this.sampleSets.size,
        poseSets: sampleCounts,
        baseCorrespondences: this.baseCorrespondence.size,
      },
    };
  }

  /** QA-only deterministic phase control; does not affect gesture behaviour. */
  debugSeek(phase, progress = 0, direction = 1) {
    const current = this.transition.phase;
    if (phase === TRANSITION_PHASES.DISSOLVING && current !== TRANSITION_PHASES.DISSOLVING) {
      if (!this.cloud.hasSource && !this.startDisintegration({ autoMaterialize: true, direction })) return false;
      else if (!this.cloud.hasSource) return false;
    }
    if (
      phase === TRANSITION_PHASES.MATERIALIZING &&
      current !== TRANSITION_PHASES.MATERIALIZING &&
      (current === TRANSITION_PHASES.ENERGY_CLOUD || current === TRANSITION_PHASES.WAITING_FOR_NEXT)
    ) {
      if (!this.materializeNext(direction)) return false;
    }
    return this.transition.debugSeek(phase, progress);
  }

  debugUnfreeze() {
    return this.transition.debugUnfreeze();
  }

  isReady(id) {
    return this.items.has(id);
  }

  getPlacementState() {
    const result = {};
    for (const item of this.items.values()) {
      const spanEffective =
        1 + (this.spanFactor - 1) * (item.definition.spanMultiplier ?? 1);
      result[item.id] = {
        scale: +item.anchor.scale.x.toFixed(3),
        offset: item.offsetCurrent.toArray().map((value) => +value.toFixed(3)),
        handLengthWorld: +this.handLengthWorld.toFixed(3),
        spanFactor: +spanEffective.toFixed(3),
        depthFactor: +this.depthFactor.toFixed(3),
      };
    }
    return result;
  }

  dispose() {
    this.cloud.dispose();
    this.transitionGroup.removeFromParent();
    for (const item of this.items.values()) {
      disposeObject(item.fadeRoot);
      item.animationController.dispose();
    }
    this.items.clear();
  }
}
