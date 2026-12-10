import * as THREE from 'three';

function createRadialTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const context = canvas.getContext('2d');
  const gradient = context.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
  gradient.addColorStop(0.12, 'rgba(255, 255, 255, 0.5)');
  gradient.addColorStop(0.38, 'rgba(255, 255, 255, 0.13)');
  gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 128, 128);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/**
 * A single 4x2 atlas of hand-drawn particle silhouettes.
 *
 * Every particle in ARCANE — ambient motes, feathers, petals, embers, pollen,
 * paw/star accents and transition fragments — samples this atlas through a
 * shader `aShape` index. That keeps the whole effect system to a handful of
 * THREE.Points draw calls instead of thousands of individual meshes, while
 * still giving each object its own visual language.
 */
export const PARTICLE_SHAPES = Object.freeze({
  mote: 0,
  feather: 1,
  petal: 2,
  ember: 3,
  star: 4,
  paw: 5,
  seed: 6,
  filament: 7,
  shard: 8,
  scale: 9,
  leaf: 10,
  spark: 11,
});

export const ATLAS_COLUMNS = 4;
export const ATLAS_ROWS = 3;

export function createParticleAtlas() {
  const cell = 128;
  const canvas = document.createElement('canvas');
  canvas.width = cell * ATLAS_COLUMNS;
  canvas.height = cell * ATLAS_ROWS;
  const context = canvas.getContext('2d');

  const drawCell = (index, draw) => {
    context.save();
    context.translate((index % ATLAS_COLUMNS) * cell, Math.floor(index / ATLAS_COLUMNS) * cell);
    draw(context);
    context.restore();
  };
  const softFill = (ctx, inner = 0.95) => {
    const gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 58);
    gradient.addColorStop(0, `rgba(255,255,255,${inner})`);
    gradient.addColorStop(0.45, 'rgba(255,255,255,0.62)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    return gradient;
  };

  // 0 — fine luminous mote.
  drawCell(PARTICLE_SHAPES.mote, (ctx) => {
    ctx.fillStyle = softFill(ctx, 1);
    ctx.beginPath();
    ctx.arc(64, 64, 58, 0, Math.PI * 2);
    ctx.fill();
  });

  // 1 — feather: tapered vane plus a fine central shaft.
  drawCell(PARTICLE_SHAPES.feather, (ctx) => {
    ctx.translate(64, 64);
    ctx.rotate(-Math.PI / 4);
    const gradient = ctx.createLinearGradient(0, -54, 0, 54);
    gradient.addColorStop(0, 'rgba(255,255,255,0.15)');
    gradient.addColorStop(0.5, 'rgba(255,255,255,0.95)');
    gradient.addColorStop(1, 'rgba(255,255,255,0.1)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(0, -56);
    ctx.bezierCurveTo(23, -26, 21, 25, 0, 56);
    ctx.bezierCurveTo(-21, 25, -23, -26, 0, -56);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.42)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, -50);
    ctx.lineTo(0, 52);
    ctx.stroke();
  });

  // 2 — petal: soft asymmetric bloom.
  drawCell(PARTICLE_SHAPES.petal, (ctx) => {
    ctx.translate(64, 64);
    ctx.rotate(0.35);
    const gradient = ctx.createRadialGradient(0, 12, 2, 0, 8, 54);
    gradient.addColorStop(0, 'rgba(255,255,255,0.98)');
    gradient.addColorStop(0.55, 'rgba(255,255,255,0.68)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(0, 54);
    ctx.bezierCurveTo(38, 26, 34, -34, 0, -52);
    ctx.bezierCurveTo(-34, -34, -38, 26, 0, 54);
    ctx.fill();
  });

  // 3 — ember: hot core with a rising tail.
  drawCell(PARTICLE_SHAPES.ember, (ctx) => {
    const gradient = ctx.createRadialGradient(64, 78, 1, 64, 70, 48);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.35, 'rgba(255,255,255,0.72)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(64, 116);
    ctx.bezierCurveTo(92, 84, 80, 30, 64, 10);
    ctx.bezierCurveTo(48, 30, 36, 84, 64, 116);
    ctx.fill();
    ctx.fillStyle = softFill(ctx, 1);
    ctx.beginPath();
    ctx.arc(64, 76, 24, 0, Math.PI * 2);
    ctx.fill();
  });

  // 4 — star: restrained four-point constellation spark.
  drawCell(PARTICLE_SHAPES.star, (ctx) => {
    ctx.translate(64, 64);
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 56);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.25, 'rgba(255,255,255,0.7)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    for (let i = 0; i < 8; i += 1) {
      const angle = (i * Math.PI) / 4 - Math.PI / 2;
      const radius = i % 2 === 0 ? 56 : 9;
      const x = Math.cos(angle) * radius;
      const y = Math.sin(angle) * radius;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
  });

  // 5 — paw print: one pad and four toes.
  drawCell(PARTICLE_SHAPES.paw, (ctx) => {
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.beginPath();
    ctx.ellipse(64, 82, 25, 20, 0, 0, Math.PI * 2);
    ctx.fill();
    for (const [x, y, radius] of [
      [35, 45, 11],
      [55, 30, 12],
      [78, 30, 12],
      [97, 46, 11],
    ]) {
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  });

  // 6 — seed / pollen grain: small tapered drop.
  drawCell(PARTICLE_SHAPES.seed, (ctx) => {
    const gradient = ctx.createRadialGradient(64, 74, 1, 64, 64, 46);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.6, 'rgba(255,255,255,0.6)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(64, 14);
    ctx.bezierCurveTo(92, 50, 88, 96, 64, 108);
    ctx.bezierCurveTo(40, 96, 36, 50, 64, 14);
    ctx.fill();
  });

  // 7 — filament: a fine vertical streak for flowing energy.
  drawCell(PARTICLE_SHAPES.filament, (ctx) => {
    const gradient = ctx.createLinearGradient(0, 8, 0, 120);
    gradient.addColorStop(0, 'rgba(255,255,255,0)');
    gradient.addColorStop(0.5, 'rgba(255,255,255,0.92)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(64, 8);
    ctx.bezierCurveTo(70, 44, 70, 84, 64, 120);
    ctx.bezierCurveTo(58, 84, 58, 44, 64, 8);
    ctx.fill();
  });

  // 8 — shard: a clean angular fragment for character-coloured pieces.
  drawCell(PARTICLE_SHAPES.shard, (ctx) => {
    const gradient = ctx.createLinearGradient(18, 18, 110, 108);
    gradient.addColorStop(0, 'rgba(255,255,255,0.95)');
    gradient.addColorStop(0.55, 'rgba(255,255,255,0.7)');
    gradient.addColorStop(1, 'rgba(255,255,255,0.18)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(64, 8);
    ctx.lineTo(112, 52);
    ctx.lineTo(84, 116);
    ctx.lineTo(22, 98);
    ctx.lineTo(12, 42);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.34)';
    ctx.lineWidth = 2;
    ctx.stroke();
  });

  // 9 — scale: overlapped crescent plate for the dragon.
  drawCell(PARTICLE_SHAPES.scale, (ctx) => {
    ctx.translate(64, 64);
    const gradient = ctx.createLinearGradient(0, -50, 0, 52);
    gradient.addColorStop(0, 'rgba(255,255,255,0.3)');
    gradient.addColorStop(0.45, 'rgba(255,255,255,0.98)');
    gradient.addColorStop(1, 'rgba(255,255,255,0.35)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(0, -54);
    ctx.bezierCurveTo(52, -30, 56, 24, 0, 56);
    ctx.bezierCurveTo(-56, 24, -52, -30, 0, -54);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.4)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, -10, 30, 0.12 * Math.PI, 0.88 * Math.PI);
    ctx.stroke();
  });

  // 10 — leaf: botanical fragment for stems and foliage.
  drawCell(PARTICLE_SHAPES.leaf, (ctx) => {
    ctx.translate(64, 64);
    ctx.rotate(-0.42);
    const gradient = ctx.createLinearGradient(0, -52, 0, 54);
    gradient.addColorStop(0, 'rgba(255,255,255,0.22)');
    gradient.addColorStop(0.5, 'rgba(255,255,255,0.96)');
    gradient.addColorStop(1, 'rgba(255,255,255,0.38)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(0, -54);
    ctx.bezierCurveTo(42, -24, 42, 26, 0, 54);
    ctx.bezierCurveTo(-42, 26, -42, -24, 0, -54);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, -46);
    ctx.lineTo(0, 50);
    ctx.stroke();
  });

  // 11 — spark: restrained four-way energy accent.
  drawCell(PARTICLE_SHAPES.spark, (ctx) => {
    ctx.translate(64, 64);
    const gradient = ctx.createRadialGradient(0, 0, 1, 0, 0, 52);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.28, 'rgba(255,255,255,0.62)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.ellipse(0, 0, 8, 56, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(0, 0, 56, 8, 0, 0, Math.PI * 2);
    ctx.fill();
  });

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

/**
 * Shared shader snippets. Both the transition cloud and the ambient field
 * sample the same atlas, so their particles read as one visual language.
 */
export const PARTICLE_VERTEX_SHADER = `
  attribute float aSize;
  attribute float aAlpha;
  attribute float aShape;
  attribute vec3 aColor;
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vShape;
  void main() {
    vColor = aColor;
    vAlpha = aAlpha;
    vShape = aShape;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = aSize * uPixelRatio * (520.0 / max(-mvPosition.z, 0.15));
    gl_Position = projectionMatrix * mvPosition;
  }
`;

export const PARTICLE_FRAGMENT_SHADER = `
  uniform sampler2D uAtlas;
  uniform float uOpacity;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vShape;
  void main() {
    if (vAlpha <= 0.002 || uOpacity <= 0.002) discard;
    vec2 point = clamp(gl_PointCoord, 0.015, 0.985);
    float column = mod(vShape + 0.5, ${ATLAS_COLUMNS}.0);
    float row = floor((vShape + 0.5) / ${ATLAS_ROWS}.0);
    vec2 uv = vec2(
      (column + point.x) / ${ATLAS_COLUMNS}.0,
      1.0 - (row + point.y) / ${ATLAS_ROWS}.0
    );
    vec4 stamp = texture2D(uAtlas, uv);
    float alpha = stamp.a * vAlpha * uOpacity;
    if (alpha <= 0.003) discard;
    gl_FragColor = vec4(vColor * (0.78 + stamp.r * 0.34), alpha);
  }
`;

/**
 * Dedicated transition shaders. The shared atlas still supplies the stamp, but
 * transition particles carry a spin value so fragment-shaped pieces can rotate
 * in screen space instead of looking like fixed billboards.
 */
export const TRANSITION_VERTEX_SHADER = `
  attribute float aSize;
  attribute float aAlpha;
  attribute float aShape;
  attribute float aSpin;
  attribute vec3 aColor;
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vShape;
  varying float vSpin;
  void main() {
    vColor = aColor;
    vAlpha = aAlpha;
    vShape = aShape;
    vSpin = aSpin;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = aSize * uPixelRatio * (520.0 / max(-mvPosition.z, 0.15));
    gl_Position = projectionMatrix * mvPosition;
  }
`;

export const TRANSITION_FRAGMENT_SHADER = `
  uniform sampler2D uAtlas;
  uniform float uOpacity;
  uniform float uGlow;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vShape;
  varying float vSpin;
  void main() {
    if (vAlpha <= 0.002 || uOpacity <= 0.002) discard;
    vec2 centered = clamp(gl_PointCoord, 0.015, 0.985) - 0.5;
    float spin = vSpin;
    float cs = cos(spin);
    float sn = sin(spin);
    vec2 point = vec2(centered.x * cs - centered.y * sn, centered.x * sn + centered.y * cs) + 0.5;
    float column = mod(vShape + 0.5, ${ATLAS_COLUMNS}.0);
    float row = floor((vShape + 0.5) / ${ATLAS_COLUMNS}.0);
    vec2 uv = vec2(
      (column + point.x) / ${ATLAS_COLUMNS}.0,
      1.0 - (row + point.y) / ${ATLAS_ROWS}.0
    );
    vec4 stamp = texture2D(uAtlas, uv);
    float alpha = stamp.a * vAlpha * uOpacity;
    if (alpha <= 0.004) discard;
    gl_FragColor = vec4(vColor * (0.74 + stamp.r * 0.3) * uGlow, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export class AmbientParticleField {
  constructor(scene, { count = 28 } = {}) {
    this.count = count;
    this.positions = new Float32Array(count * 3);
    this.speeds = new Float32Array(count);
    this.phases = new Float32Array(count);

    for (let index = 0; index < count; index += 1) {
      const offset = index * 3;
      this.positions[offset] = (Math.random() - 0.5) * 15;
      this.positions[offset + 1] = (Math.random() - 0.5) * 8;
      this.positions[offset + 2] = -3 + Math.random() * 4;
      this.speeds[index] = 0.04 + Math.random() * 0.11;
      this.phases[index] = Math.random() * Math.PI * 2;
    }

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    this.material = new THREE.PointsMaterial({
      color: 0x9ce9f5,
      size: 0.018,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    scene.add(this.points);
    this.targetColor = new THREE.Color(0x9ce9f5);
  }

  update(elapsed, delta, color) {
    if (color !== undefined) this.targetColor.set(color);
    this.material.color.lerp(this.targetColor, 1 - Math.exp(-delta * 2.4));

    const attribute = this.geometry.getAttribute('position');
    for (let index = 0; index < this.count; index += 1) {
      const offset = index * 3;
      this.positions[offset + 1] += this.speeds[index] * delta;
      this.positions[offset] += Math.sin(elapsed * 0.22 + this.phases[index]) * delta * 0.008;
      if (this.positions[offset + 1] > 4.2) this.positions[offset + 1] = -4.2;
      attribute.setY(index, this.positions[offset + 1]);
      attribute.setX(index, this.positions[offset]);
    }
    attribute.needsUpdate = true;
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    this.points.removeFromParent();
  }
}

export function createAuraSprite(color, sharedTexture) {
  const material = new THREE.SpriteMaterial({
    map: sharedTexture,
    color,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
  });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(2.6, 2.6, 1);
  sprite.renderOrder = -1;
  return sprite;
}

export { createRadialTexture };
