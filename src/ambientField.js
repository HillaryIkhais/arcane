import * as THREE from 'three';
import {
  PARTICLE_FRAGMENT_SHADER,
  PARTICLE_SHAPES,
  PARTICLE_VERTEX_SHADER,
} from './effects.js';

/**
 * The Living Field: one shader-driven particle system for the whole scene.
 *
 * A single THREE.Points buffer holds every layer — distant drifting motes,
 * motes orbiting the cuboid's twelve edges, object-specific ambience, the
 * hand's velocity wake and pinch concentration. Ripples are a small pool of
 * additive rings. Nothing here is a thousand individual meshes, and nothing
 * covers the webcam: alpha stays low except immediately around the interaction.
 */

const RANGE = Object.freeze({
  ambient: [0, 240],
  boundary: [240, 430],
  object: [430, 640],
  wake: [640, 850],
  pinch: [850, 940],
});
const TOTAL = 940;

const PERSONALITY_STYLE = Object.freeze({
  swan: Object.freeze({
    shape: PARTICLE_SHAPES.feather,
    accent: 0xd9f2ff,
    secondary: 0xffffff,
  }),
  snoopy: Object.freeze({
    shape: PARTICLE_SHAPES.star,
    accent: 0xffe6ab,
    secondary: 0xffffff,
  }),
  flowers: Object.freeze({
    shape: PARTICLE_SHAPES.petal,
    accent: 0xffc3d7,
    secondary: 0xf3da8f,
  }),
  dragon: Object.freeze({
    shape: PARTICLE_SHAPES.ember,
    accent: 0xff8a45,
    secondary: 0xffd484,
  }),
});

const DEFAULT_CUBOID_SIZE = new THREE.Vector3(2.65, 2.45, 1.65);

const EDGES = (() => {
  const edges = [];
  for (const y of [-1, 1]) {
    for (const z of [-1, 1]) {
      edges.push([[ -0.5, y * 0.5, z * 0.5], [0.5, y * 0.5, z * 0.5]]);
    }
  }
  for (const x of [-1, 1]) {
    for (const z of [-1, 1]) {
      edges.push([[x * 0.5, -0.5, z * 0.5], [x * 0.5, 0.5, z * 0.5]]);
    }
  }
  for (const x of [-1, 1]) {
    for (const y of [-1, 1]) {
      edges.push([[x * 0.5, y * 0.5, -0.5], [x * 0.5, y * 0.5, 0.5]]);
    }
  }
  return edges;
})();

function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const _color = new THREE.Color();
const _velocity = new THREE.Vector3();
const _zero = new THREE.Vector3();
const _scratch = new THREE.Vector3();

export class AmbientField {
  constructor({ atlasTexture } = {}) {
    this.group = new THREE.Group();
    this.group.name = 'ambient-field';
    this.random = createRandom(47);
    this.personality = 'swan';
    this.style = PERSONALITY_STYLE.swan;
    this.presence = 0;
    this.energy = 0;
    this.pinchWasActive = false;
    this.lastWake = -1;
    this.lastSwanRipple = -1;
    this.previousBeat = 0;
    this.beatCount = 0;
    this.wakeCursor = 0;
    this.density = 1;

    this.positions = new Float32Array(TOTAL * 3);
    this.colors = new Float32Array(TOTAL * 3);
    this.sizes = new Float32Array(TOTAL);
    this.alphas = new Float32Array(TOTAL);
    this.shapes = new Float32Array(TOTAL);
    this.seeds = new Float32Array(TOTAL);
    this.baseAlpha = new Float32Array(TOTAL);
    this.life = new Float32Array(TOTAL);
    this.maxLife = new Float32Array(TOTAL);
    this.velocities = new Float32Array(TOTAL * 3);

    for (let i = 0; i < TOTAL; i += 1) {
      const o = i * 3;
      this.seeds[i] = this.random() * Math.PI * 2;
      if (i >= RANGE.ambient[0] && i < RANGE.ambient[1]) {
        this.positions[o] = (this.random() - 0.5) * 15;
        this.positions[o + 1] = (this.random() - 0.5) * 8;
        this.positions[o + 2] = -4.5 + this.random() * 5;
        const depth = this.random();
        this.sizes[i] = 0.012 + depth * 0.016;
        this.baseAlpha[i] = 0.09 + depth * 0.16;
        this.shapes[i] = depth > 0.82 ? PARTICLE_SHAPES.filament : PARTICLE_SHAPES.mote;
        _color.setHex(depth > 0.5 ? 0xb9e7f2 : 0xe8f7ff);
        this.setRGB(i, _color);
      } else if (i >= RANGE.boundary[0] && i < RANGE.boundary[1]) {
        this.sizes[i] = 0.014 + this.random() * 0.014;
        this.baseAlpha[i] = 0.2 + this.random() * 0.3;
        this.shapes[i] = PARTICLE_SHAPES.filament;
        _color.setHex(0xd8f4ff);
        this.setRGB(i, _color);
      } else if (i >= RANGE.object[0] && i < RANGE.object[1]) {
        this.sizes[i] = 0.02 + this.random() * 0.022;
        this.baseAlpha[i] = 0.18 + this.random() * 0.3;
        this.shapes[i] = PARTICLE_SHAPES.mote;
        _color.setHex(0xd9f2ff);
        this.setRGB(i, _color);
      } else if (i >= RANGE.wake[0] && i < RANGE.wake[1]) {
        this.sizes[i] = 0.018 + this.random() * 0.016;
        this.shapes[i] = PARTICLE_SHAPES.mote;
        _color.setHex(0xdff6ff);
        this.setRGB(i, _color);
      } else {
        this.sizes[i] = 0.02 + this.random() * 0.016;
        this.shapes[i] = PARTICLE_SHAPES.star;
        _color.setHex(0xffe9bd);
        this.setRGB(i, _color);
      }
    }

    this.geometry = new THREE.BufferGeometry();
    const addAttribute = (name, array, itemSize = 1) => {
      const attribute = new THREE.BufferAttribute(array, itemSize);
      attribute.setUsage(THREE.DynamicDrawUsage);
      this.geometry.setAttribute(name, attribute);
    };
    addAttribute('position', this.positions, 3);
    addAttribute('aColor', this.colors, 3);
    addAttribute('aSize', this.sizes);
    addAttribute('aAlpha', this.alphas);
    addAttribute('aShape', this.shapes);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uAtlas: { value: atlasTexture },
        uOpacity: { value: 1 },
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 1.75) },
      },
      vertexShader: PARTICLE_VERTEX_SHADER,
      fragmentShader: PARTICLE_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(this.geometry, this.material);
    this.points.name = 'living-field-particles';
    this.points.frustumCulled = false;
    this.points.renderOrder = 3;
    this.group.add(this.points);

    // Ripples: restrained expanding rings for water, wingbeats and releases.
    this.ripples = [];
    for (let i = 0; i < 8; i += 1) {
      const material = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(new THREE.RingGeometry(0.965, 1, 96), material);
      mesh.visible = false;
      mesh.renderOrder = 2;
      this.group.add(mesh);
      this.ripples.push({
        mesh,
        active: false,
        time: 0,
        duration: 1,
        radius: 1,
        strength: 0.3,
      });
    }
  }

  setPixelRatio(ratio) {
    this.material.uniforms.uPixelRatio.value = ratio;
  }

  /** Active portion of a layer at the current quality density. */
  activeEnd([start, end]) {
    return start + Math.max(1, Math.round((end - start) * this.density));
  }

  /**
   * Reduce particle density without reallocating buffers. Inactive slots stay
   * allocated but are dark and skipped by the update loops, so switching
   * quality never creates garbage or a visible pop.
   */
  setDensity(factor) {
    const next = Number.isFinite(factor) ? Math.max(0.25, Math.min(1, factor)) : 1;
    if (next === this.density) return;
    this.density = next;
    for (const range of Object.values(RANGE)) {
      const activeEnd = this.activeEnd(range);
      for (let i = activeEnd; i < range[1]; i += 1) this.alphas[i] = 0;
    }
    this.geometry.getAttribute('aAlpha').needsUpdate = true;
  }

  setRGB(index, color) {
    const o = index * 3;
    this.colors[o] = color.r;
    this.colors[o + 1] = color.g;
    this.colors[o + 2] = color.b;
  }

  setPersonality(personality) {
    if (personality === this.personality) return;
    this.personality = personality;
    this.style = PERSONALITY_STYLE[personality] ?? PERSONALITY_STYLE.swan;

    for (let i = RANGE.object[0]; i < RANGE.object[1]; i += 1) {
      const accent = i % 4 === 0 ? this.style.secondary : this.style.accent;
      _color.setHex(accent);
      this.setRGB(i, _color);
      this.shapes[i] = i % 7 === 0 ? PARTICLE_SHAPES.mote : this.style.shape;
    }
    for (let i = RANGE.wake[0]; i < RANGE.wake[1]; i += 1) {
      _color.setHex(this.style.accent);
      this.setRGB(i, _color);
      this.shapes[i] = personality === 'dragon' ? PARTICLE_SHAPES.ember : PARTICLE_SHAPES.mote;
    }
    for (let i = RANGE.pinch[0]; i < RANGE.pinch[1]; i += 1) {
      _color.setHex(this.style.secondary);
      this.setRGB(i, _color);
      this.shapes[i] = personality === 'flowers' ? PARTICLE_SHAPES.seed : PARTICLE_SHAPES.star;
    }
    this.geometry.getAttribute('aColor').needsUpdate = true;
    this.geometry.getAttribute('aShape').needsUpdate = true;
  }

  emitWake(handPosition, velocityVector, speed, elapsed, energy) {
    const amount = Math.max(1, Math.min(6, Math.ceil(speed * 0.8)));
    _velocity.copy(velocityVector);
    if (_velocity.lengthSq() > 1e-5) _velocity.normalize();
    else _velocity.set(0, 1, 0);

    for (let n = 0; n < amount; n += 1) {
      const wakeCount = this.activeEnd(RANGE.wake) - RANGE.wake[0];
      const index = RANGE.wake[0] + (this.wakeCursor % wakeCount);
      this.wakeCursor += 1;
      const o = index * 3;
      this.positions[o] = handPosition.x + (this.random() - 0.5) * 0.12 - _velocity.x * 0.04;
      this.positions[o + 1] = handPosition.y + (this.random() - 0.5) * 0.12 - _velocity.y * 0.04;
      this.positions[o + 2] = handPosition.z + (this.random() - 0.5) * 0.12 - _velocity.z * 0.04;
      this.velocities[o] = -_velocity.x * 0.18 + (this.random() - 0.5) * 0.22;
      this.velocities[o + 1] = -_velocity.y * 0.12 + (this.random() - 0.5) * 0.16;
      this.velocities[o + 2] = -_velocity.z * 0.12 + (this.random() - 0.5) * 0.18;
      const duration = 0.45 + this.random() * 0.55;
      this.life[index] = duration;
      this.maxLife[index] = duration;
      this.baseAlpha[index] = (0.22 + Math.min(speed, 6) * 0.07) * (0.75 + energy * 0.5);
      this.sizes[index] = 0.016 + this.random() * 0.02;
    }
  }

  emitRipple(position, color, { radius = 1, duration = 1.1, strength = 0.3, horizontal = true } = {}) {
    let ripple = this.ripples.find((entry) => !entry.active);
    if (!ripple) ripple = this.ripples.reduce((oldest, entry) => (entry.time > oldest.time ? entry : oldest));
    ripple.active = true;
    ripple.time = 0;
    ripple.duration = duration;
    ripple.radius = radius;
    ripple.strength = strength;
    ripple.mesh.position.copy(position);
    ripple.mesh.rotation.set(horizontal ? -Math.PI / 2 : 0, 0, 0);
    ripple.mesh.material.color.set(color);
    ripple.mesh.visible = true;
  }

  update(delta, elapsed, context = {}) {
    const step = Number.isFinite(delta) ? Math.max(0, Math.min(delta, 0.5)) : 0;
    const speed = Number.isFinite(context.handVelocity) ? context.handVelocity : 0;
    const handPosition = context.handPosition;
    const velocityVector = context.handVelocityVector ?? _zero;
    const pinchPoint = context.pinchPoint;
    // During pinch-to-vanish the fingertips belong to the interaction, not
    // to the ambient field: no concentration orb and no release ripple
    // (the true->false flip would otherwise emit exactly that ring).
    const pinchInteraction = Boolean(context.pinchInteractionActive);
    const pinchActive = Boolean(context.pinchActive && pinchPoint && !pinchInteraction);
    // A ripple emitted just before contact (swan breathing ring, dragon
    // beat ring, pinch release) must not linger as a stray ring inside the
    // otherwise empty cube during the vanished hold.
    if (pinchInteraction) {
      for (const ripple of this.ripples) {
        ripple.active = false;
        ripple.mesh.visible = false;
      }
    }
    const objectPosition = context.objectPosition;
    const cuboidPosition = context.cuboidPosition ?? _zero;
    const size = context.cuboidSize ?? DEFAULT_CUBOID_SIZE;
    const ambientEnd = this.activeEnd(RANGE.ambient);
    const boundaryEnd = this.activeEnd(RANGE.boundary);
    const objectEnd = this.activeEnd(RANGE.object);
    const wakeEnd = this.activeEnd(RANGE.wake);
    const pinchEnd = this.activeEnd(RANGE.pinch);

    this.setPersonality(context.personality ?? 'swan');
    const presenceTarget = context.visible ? 1 : 0;
    this.presence = THREE.MathUtils.lerp(this.presence, presenceTarget, 1 - Math.exp(-4.5 * step));
    this.energy = THREE.MathUtils.lerp(this.energy, context.energy ?? 0, 1 - Math.exp(-3.5 * step));
    const presence = this.presence;
    const energy = this.energy;

    // Distant/mid/near drifting layers.
    for (let i = RANGE.ambient[0]; i < ambientEnd; i += 1) {
      const o = i * 3;
      this.positions[o + 1] += (0.02 + this.seeds[i] * 0.004) * step * (1 + energy * 0.4);
      this.positions[o] += Math.sin(elapsed * 0.18 + this.seeds[i]) * step * 0.012;
      if (this.positions[o + 1] > 4.5) this.positions[o + 1] = -4.5;
      this.alphas[i] = this.baseAlpha[i] * (0.55 + 0.45 * Math.sin(elapsed * 0.7 + this.seeds[i])) * Math.max(presence, 0.25);
    }

    // Motes tracing the twelve cuboid edges; faster and brighter with hand speed.
    const boundarySpeedBoost = Math.min(speed, 6) * 0.006;
    for (let i = RANGE.boundary[0]; i < boundaryEnd; i += 1) {
      const edge = EDGES[i % EDGES.length];
      const phase = this.seeds[i] * 0.16;
      const t = (phase + elapsed * (0.045 + (i % 5) * 0.006 + boundarySpeedBoost) + energy * 0.08) % 1;
      const o = i * 3;
      for (let axis = 0; axis < 3; axis += 1) {
        const value = edge[0][axis] + (edge[1][axis] - edge[0][axis]) * t;
        const jitter = Math.sin(elapsed * 1.4 + this.seeds[i] + axis) * 0.012;
        this.positions[o + axis] =
          cuboidPosition.getComponent(axis) + (value + jitter) * size.getComponent(axis);
      }
      const pulse = 0.65 + 0.35 * Math.sin(elapsed * (2.2 + boundarySpeedBoost * 30) + this.seeds[i]);
      this.alphas[i] = this.baseAlpha[i] * presence * pulse * (0.7 + Math.min(speed, 5) * 0.07);
    }

    // Object-specific ambience: feathers, stars, petals or embers orbiting the model.
    if (objectPosition) {
      for (let i = RANGE.object[0]; i < objectEnd; i += 1) {
        const seed = this.seeds[i];
        const theta = seed + elapsed * (0.16 + (i % 4) * 0.018 + energy * 0.1);
        const orbit = 0.42 + (i % 11) * 0.045;
        const o = i * 3;
        this.positions[o] = objectPosition.x + Math.cos(theta) * orbit;
        this.positions[o + 1] =
          objectPosition.y + Math.sin(elapsed * (0.4 + (i % 3) * 0.07) + seed) * 0.38;
        this.positions[o + 2] = objectPosition.z + Math.sin(theta) * orbit * 0.85;
        this.alphas[i] =
          this.baseAlpha[i] * presence * (0.5 + 0.5 * Math.sin(elapsed * 1.1 + seed)) * (0.7 + energy * 0.6);
      }
    } else {
      for (let i = RANGE.object[0]; i < objectEnd; i += 1) this.alphas[i] = 0;
    }

    // Hand velocity wake — emitted only while the primary hand actually moves.
    if (handPosition && speed > 0.35 && elapsed - this.lastWake > 0.05) {
      this.lastWake = elapsed;
      this.emitWake(handPosition, velocityVector, speed, elapsed, energy);
    }
    for (let i = RANGE.wake[0]; i < wakeEnd; i += 1) {
      if (this.life[i] <= 0) {
        this.alphas[i] = 0;
        continue;
      }
      this.life[i] -= step;
      const o = i * 3;
      const damping = Math.exp(-2.1 * step);
      this.velocities[o] *= damping;
      this.velocities[o + 1] *= damping;
      this.velocities[o + 2] *= damping;
      this.positions[o] += this.velocities[o] * step;
      this.positions[o + 1] += this.velocities[o + 1] * step;
      this.positions[o + 2] += this.velocities[o + 2] * step;
      const remaining = Math.max(0, this.life[i]) / Math.max(this.maxLife[i], 0.001);
      this.alphas[i] = this.baseAlpha[i] * remaining * remaining * presence;
    }

    // Pinch: energy concentrates at the fingertips, then releases outward.
    if (pinchActive) {
      for (let i = RANGE.pinch[0]; i < pinchEnd; i += 1) {
        const seed = this.seeds[i];
        const theta = seed + elapsed * 0.9;
        const radius = 0.035 + (i % 9) * 0.012;
        const o = i * 3;
        this.positions[o] = pinchPoint.x + Math.cos(theta) * radius;
        this.positions[o + 1] = pinchPoint.y + Math.sin(theta * 1.3) * radius;
        this.positions[o + 2] = pinchPoint.z + Math.sin(theta) * radius;
        this.alphas[i] = (0.45 + 0.4 * Math.sin(elapsed * 4 + seed)) * presence;
      }
      if (!this.pinchWasActive) {
        this.emitRipple(pinchPoint, this.style.secondary, {
          radius: 0.42,
          duration: 0.7,
          strength: 0.32,
          horizontal: false,
        });
      }
    } else {
      if (this.pinchWasActive && pinchPoint && !pinchInteraction) {
        this.emitRipple(pinchPoint, this.style.accent, {
          radius: 0.7,
          duration: 0.9,
          strength: 0.36,
          horizontal: false,
        });
        for (let i = RANGE.pinch[0]; i < pinchEnd; i += 1) {
          const o = i * 3;
          this.velocities[o] = (this.random() - 0.5) * 0.5;
          this.velocities[o + 1] = (this.random() - 0.5) * 0.5;
          this.velocities[o + 2] = (this.random() - 0.5) * 0.5;
          this.life[i] = 0.5 + this.random() * 0.3;
          this.maxLife[i] = this.life[i];
          this.baseAlpha[i] = 0.45;
        }
      }
      for (let i = RANGE.pinch[0]; i < pinchEnd; i += 1) {
        if (this.life[i] <= 0) {
          this.alphas[i] = 0;
          continue;
        }
        this.life[i] -= step;
        const o = i * 3;
        this.positions[o] += this.velocities[o] * step;
        this.positions[o + 1] += this.velocities[o + 1] * step;
        this.positions[o + 2] += this.velocities[o + 2] * step;
        const remaining = Math.max(0, this.life[i]) / Math.max(this.maxLife[i], 0.001);
        this.alphas[i] = this.baseAlpha[i] * remaining * presence;
      }
    }
    this.pinchWasActive = pinchActive;

    // Breathing ripples: a water circle under the swan, restrained wingbeat
    // rings for the dragon. No permanent glowing lines are left behind.
    const beat = Number.isFinite(context.beat) ? context.beat : 0;
    if (objectPosition && !pinchInteraction && this.personality === 'swan' && elapsed - this.lastSwanRipple > 2.6) {
      this.lastSwanRipple = elapsed;
      _scratch.copy(objectPosition);
      _scratch.y -= 0.36;
      this.emitRipple(_scratch, 0xbfe9f5, {
        radius: 0.72,
        duration: 1.8,
        strength: 0.13,
        horizontal: true,
      });
    }
    if (objectPosition && !pinchInteraction && (context.energy ?? 0) < 0.05 && this.personality === 'dragon' && this.previousBeat < 0 && beat >= 0) {
      this.beatCount += 1;
      if (this.beatCount % 2 === 0) {
        this.emitRipple(objectPosition, 0xff9a4d, {
          radius: 0.85,
          duration: 0.9,
          strength: 0.2,
          horizontal: false,
        });
      }
    }
    this.previousBeat = beat;

    for (const ripple of this.ripples) {
      if (!ripple.active) continue;
      ripple.time += step;
      const k = ripple.time / ripple.duration;
      if (k >= 1) {
        ripple.active = false;
        ripple.mesh.visible = false;
        ripple.mesh.material.opacity = 0;
        continue;
      }
      const scale = 0.12 + k * ripple.radius;
      ripple.mesh.scale.setScalar(scale);
      ripple.mesh.material.opacity = ripple.strength * (1 - k) * (1 - k) * presence;
    }

    const attributes = this.geometry.attributes;
    attributes.position.needsUpdate = true;
    attributes.aColor.needsUpdate = true;
    attributes.aAlpha.needsUpdate = true;
    attributes.aShape.needsUpdate = true;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    for (const ripple of this.ripples) {
      ripple.mesh.geometry.dispose();
      ripple.mesh.material.dispose();
    }
    this.group.removeFromParent();
  }
}
