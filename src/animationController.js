import * as THREE from 'three';
import { OBJECT_ANIMATIONS } from './config.js';

// Scratch objects reused every frame — no per-frame allocation.
const _quat = new THREE.Quaternion();
const _euler = new THREE.Euler();

function normalizeClipName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_');
}

function findAction(actions, preferredTerms, fallbackIndex = 0) {
  const available = [...actions.values()];
  for (const term of preferredTerms) {
    const match = available.find((action) => normalizeClipName(action.getClip().name).includes(term));
    if (match) return match;
  }
  return available[fallbackIndex] ?? null;
}

function findHead(root) {
  let head = null;
  root.traverse((object) => {
    if (!head && /head|skull|neck/i.test(object.name)) head = object;
  });
  return head;
}

function findByName(root, pattern) {
  const matches = [];
  root.traverse((object) => {
    if (pattern.test(object.name)) matches.push(object);
  });
  return matches;
}

/**
 * Per-object animation profile.
 *
 * rotationSeconds: retained for compatibility; the 360° turntable it drove
 *                  was removed in favour of hand-derived orientation.
 * floating: gentle vertical bobbing.
 * personality: swan | snoopy | flowers | dragon — drives character-specific motion.
 */
export const OBJECT_ANIMATION_PROFILES = Object.freeze({
  swan: Object.freeze({
    rotationSeconds: OBJECT_ANIMATIONS.swan.rotationDuration,
    floating: true,
    floatAmplitude: 0.06,
    floatSpeed: 1.1,
    personality: 'swan',
    tilt: 0.04,
    wingEnabled: true,
  }),
  snoopy: Object.freeze({
    rotationSeconds: OBJECT_ANIMATIONS.snoopy.rotationDuration,
    floating: true,
    floatAmplitude: 0.05,
    floatSpeed: 1.4,
    personality: 'snoopy',
    bounce: true,
    headEnabled: true,
  }),
  flowers: Object.freeze({
    rotationSeconds: OBJECT_ANIMATIONS.flowers.rotationDuration,
    floating: true,
    floatAmplitude: 0.04,
    floatSpeed: 0.9,
    personality: 'flowers',
    sway: true,
  }),
  dragon: Object.freeze({
    rotationSeconds: OBJECT_ANIMATIONS.dragon.rotationDuration,
    floating: true,
    floatAmplitude: 0.05,
    floatSpeed: 1.6,
    personality: 'dragon',
    wingEnabled: true,
    tailEnabled: true,
  }),
});

/**
 * Owns the per-object motion: a subtle idle sway, gentle floating, and
 * object-specific character animation. The 360° turntable that used to live
 * here is gone — the object's orientation is driven by the hand and applied
 * to the anchor group, so this controller only adds life on top of it.
 *
 * The root anchor group already sits at the object's world position. This
 * controller rotates and floats the floatRoot (the geometry) inside that
 * anchor, pivoting on the hand-contact point the model was re-centred to.
 */
export class AnimationController {
  constructor(item) {
    this.item = item;
    this.profile = OBJECT_ANIMATION_PROFILES[item.personality] ?? OBJECT_ANIMATION_PROFILES.swan;
    this.mixer = item.animations?.length ? new THREE.AnimationMixer(item.root) : null;
    this.actions = new Map();
    this.activeAction = null;
    this.head = findHead(item.root);

    // Per-object random seeds so identical motions don't synchronize across objects.
    this.seed = Math.random() * Math.PI * 2;

    if (this.mixer) {
      for (const animation of item.animations) {
        this.actions.set(animation.name, this.mixer.clipAction(animation));
      }
      this.playPreferredAnimation();
    }

    // Current idle yaw. The forced turntable accumulation was removed; these
    // now hold the subtle idle value so the profiles and transition hand-off
    // keep reading a well-defined angle.
    this.rotationAngle = 0;
    this.referenceAngle = 0;
    this.bounceTime = 0;
    this.wingTime = 0;
    // Exposed to the ambient field so wake intensity and ripples follow the same beat
    // that drives the model, rather than a disconnected timer.
    this.beat = 0;
    this.trailEnergy = 0;

    // Bones the loaded clips actually drive. Offsets applied to these must be
    // multiplied on top of the clip pose every frame; bones the clips ignore
    // need their rest pose restored first, or offsets would accumulate.
    this.animatedBoneNames = new Set();
    for (const animation of item.animations) {
      for (const track of animation.tracks) {
        this.animatedBoneNames.add(track.name.split('.')[0]);
      }
    }

    // One traverse at construction instead of one per frame. The rest pose of
    // every node we nudge is remembered so procedural offsets stay additive
    // and never destroy the model's authored pose.
    this.wingNodes = findByName(item.root, /wing|remig|covert/i);
    this.swayNodes = findByName(item.root, /stem|leaf|petal|rose|daisy/i);
    for (const node of [...this.wingNodes, ...this.swayNodes]) {
      node.userData.arcaneRest = node.rotation.clone();
      node.userData.swaySeed = Math.random() * Math.PI * 2;
    }
  }

  playPreferredAnimation() {
    const personality = this.item.personality;
    let action = null;

    if (personality === 'dragon') {
      action =
        this.actions.get('CharacterArmature|Flying_Idle') ??
        this.actions.get('Flying_Idle') ??
        findAction(this.actions, ['fly', 'idle']);
    } else if (personality === 'snoopy') {
      action =
        this.actions.get('Walk') ??
        findAction(this.actions, ['walk', 'idle']);
    }

    if (action) {
      this.activeAction = action;
      action.play();
    }
  }

  update(elapsed, delta, { velocity = 0, wallDelta = delta } = {}) {
    // Rotation and authored clips follow real elapsed time, never a frame
    // count. `delta` is kept for damping stability; `wallDelta` is the
    // unclamped frame interval so 360°/rotationSeconds holds even when the
    // renderer is running at only a few FPS on a software rasterizer.
    const spinDelta = Number.isFinite(wallDelta) ? Math.max(0, Math.min(wallDelta, 3)) : delta;
    if (this.mixer) {
      this.mixer.update(spinDelta);
    }

    const profile = this.profile;
    const item = this.item;
    const floatRoot = item.floatRoot;

    if (!floatRoot) return;

    // Defensive: never let a bad delta poison the transform permanently.
    if (!Number.isFinite(floatRoot.position.x)) floatRoot.position.x = 0;
    if (!Number.isFinite(floatRoot.position.y)) floatRoot.position.y = 0;
    if (!Number.isFinite(floatRoot.position.z)) floatRoot.position.z = 0;
    if (!Number.isFinite(floatRoot.rotation.x)) floatRoot.rotation.x = 0;
    if (!Number.isFinite(floatRoot.rotation.y)) floatRoot.rotation.y = 0;
    if (!Number.isFinite(floatRoot.rotation.z)) floatRoot.rotation.z = 0;

    // The forced 360° turntable is gone. Orientation now comes from the hand
    // and is applied to the anchor group; floatRoot only carries a subtle
    // idle yaw so the model breathes instead of spinning on a platter.
    // `rotationAngle`/`referenceAngle` remain as the current idle yaw so the
    // per-object profiles and transition hand-off keep their existing shape.
    const safeVelocity = Number.isFinite(velocity) ? Math.max(0, Math.min(velocity, 200)) : 0;
    this.trailEnergy = THREE.MathUtils.lerp(
      this.trailEnergy,
      Math.min(safeVelocity / 45, 1),
      1 - Math.exp(-4 * delta),
    );
    const idleYaw = Math.sin(elapsed * 0.3 + this.seed) * 0.04;
    this.referenceAngle = idleYaw;
    this.rotationAngle = idleYaw;
    floatRoot.rotation.y = idleYaw;

    // Gentle vertical floating around the anchor position.
    if (profile.floating) {
      const bob = Math.sin(elapsed * profile.floatSpeed + this.seed) * profile.floatAmplitude;
      const verticalDrift = Math.cos(elapsed * profile.floatSpeed * 0.7 + this.seed) * profile.floatAmplitude * 0.5;
      floatRoot.position.y = bob;
      floatRoot.position.z = verticalDrift;
    }

    // Character-specific motion layered on top of rotation and float.
    if (profile.personality === 'swan') {
      this.animateSwan(elapsed, spinDelta, floatRoot, velocity);
    } else if (profile.personality === 'snoopy') {
      this.animateSnoopy(elapsed, spinDelta, floatRoot, velocity);
    } else if (profile.personality === 'flowers') {
      this.animateFlowers(elapsed, spinDelta, floatRoot);
    } else if (profile.personality === 'dragon') {
      this.animateDragon(elapsed, spinDelta, floatRoot, velocity);
    }
  }

  animateSwan(elapsed, delta, floatRoot, velocity) {
    // Gentle whole-body nod and roll. The swan model has no skeleton, so the
    // brief's "neck movement" is expressed as a body-level sway, with the
    // separately modelled wing/covert pieces fluttering on top.
    const neckSway = Math.sin(elapsed * 1.3 + this.seed) * 0.04;
    const headTilt =
      Math.cos(elapsed * 0.9 + this.seed) * 0.02 +
      Math.sin(this.rotationAngle) * 0.01 +
      this.trailEnergy * 0.015;
    floatRoot.rotation.x = neckSway;
    floatRoot.rotation.z = headTilt;
    this.beat = Math.sin(elapsed * 0.8 + this.seed);

    // Subtle wing movement — additive over each wing node's rest pose so the
    // authored folded-wing geometry is never overwritten.
    const flap = Math.sin(elapsed * 1.6 + this.seed) * 0.03;
    const sweep = Math.sin(elapsed * 2.2 + this.seed) * 0.015;
    for (const node of this.wingNodes) {
      const rest = node.userData.arcaneRest;
      node.rotation.set(rest.x + flap, rest.y, rest.z + sweep);
    }
  }

  animateSnoopy(elapsed, delta, floatRoot, velocity) {
    // Gentle character bounce tied to movement speed.
    const safeVelocity = Number.isFinite(velocity) ? Math.max(0, Math.min(velocity, 200)) : 0;
    const bounceSpeed = 3.0 + safeVelocity * 1.2;
    if (Number.isFinite(bounceSpeed) && Number.isFinite(delta)) {
      this.bounceTime += delta * bounceSpeed;
    }
    const bounce = Math.abs(Math.sin(this.bounceTime)) * 0.02;
    if (Number.isFinite(bounce)) {
      floatRoot.position.y += bounce;
    }

    // Slight head tilt following motion direction — layered on top of the
    // subtle idle yaw.
    floatRoot.rotation.x = Math.sin(elapsed * 2.0 + this.seed) * 0.02;
    floatRoot.rotation.z =
      Math.cos(elapsed * 1.6 + this.seed) * 0.015 + this.trailEnergy * 0.012;
    this.beat = Math.sin(this.bounceTime * Math.PI);

    // Real rig usage: the model's only head bone is DEF-head_07, driven with
    // an additive offset on top of the Walk clip. The asset has no ear bones,
    // so ear motion from the brief is intentionally omitted rather than faked.
    if (this.head) {
      _euler.set(
        Math.cos(elapsed * 1.1 + this.seed) * 0.05,
        Math.sin(elapsed * 0.8 + this.seed) * 0.09,
        Math.sin(elapsed * 1.7 + this.seed) * 0.04,
      );
      this.applyBoneOffset(this.head, _quat.setFromEuler(_euler));
    }
  }

  /**
   * Add a small procedural rotation on top of whatever pose the bone is in.
   * Clips rewrite the bone's quaternion every frame, so for animated bones
   * the offset is simply multiplied on; bones no clip touches are restored
   * from their captured rest pose first, so the offset never accumulates.
   */
  applyBoneOffset(bone, quaternion) {
    if (this.animatedBoneNames.has(bone.name)) {
      bone.quaternion.multiply(quaternion);
      return;
    }
    if (!bone.userData.arcaneRestQuat) {
      bone.userData.arcaneRestQuat = bone.quaternion.clone();
    }
    bone.quaternion.copy(bone.userData.arcaneRestQuat).multiply(quaternion);
  }

  animateFlowers(elapsed, delta, floatRoot) {
    // Subtle, independent per-stem sway: each flower node has its own cached
    // seed and speed, so the bouquet breathes instead of moving as one block.
    this.beat = Math.sin(elapsed * 0.8 + this.seed);
    floatRoot.rotation.z = this.beat * 0.012 + this.trailEnergy * 0.01;
    for (const node of this.swayNodes) {
      const rest = node.userData.arcaneRest;
      const seed = node.userData.swaySeed;
      const swaySpeed = 0.8 + (seed % 1) * 0.6;
      node.rotation.z = rest.z + Math.sin(elapsed * swaySpeed + seed) * 0.025;
      node.rotation.x =
        rest.x + Math.cos(elapsed * swaySpeed * 0.8 + seed * 0.7) * 0.015;
    }
  }

  animateDragon(elapsed, delta, floatRoot, velocity) {
    // The dragon asset is a single rigid mesh: 0 clips, 0 skins and no
    // wing/tail sub-nodes to rotate. Wing flapping and tail motion are
    // therefore expressed as body-level flight dynamics — a rhythmic pitch
    // surge and banking roll locked to the flap beat, plus a lift bob on the
    // downbeat — layered on the subtle idle yaw.
    this.wingTime += delta * 1.6;
    const beat = Math.sin(this.wingTime * Math.PI * 2);
    this.beat = beat;

    floatRoot.rotation.x =
      Math.sin(elapsed * 1.1 + this.seed) * 0.02 + beat * 0.03;
    floatRoot.rotation.z =
      Math.cos(elapsed * 0.9 + this.seed) * 0.015 + beat * 0.015 + this.trailEnergy * 0.02;
    // Rise on the beat, as if the wings were pushing air down.
    floatRoot.position.y += Math.max(0, beat) * 0.02;
  }

  dispose() {
    if (this.mixer) {
      this.mixer.stopAllAction();
      this.mixer.uncacheRoot(this.item.root);
    }
    this.actions.clear();
    this.activeAction = null;
  }
}
