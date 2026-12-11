import * as THREE from 'three';
import {
  PARTICLE_SHAPES,
  TRANSITION_FRAGMENT_SHADER,
  TRANSITION_VERTEX_SHADER,
  createParticleAtlas,
} from './effects.js';

/**
 * Geometry-aware ARCANE transitions.
 *
 * Surface samples are precomputed from the real triangles of every loaded
 * model — weighted by surface area, transformed into the live float-root pose,
 * coloured from material base colours, vertex colours and diffuse textures,
 * and tagged with the same procedural erosion field used by the mesh shader.
 * At gesture time the system only copies deterministic buffers and integrates
 * pre-seeded particles; no asset loading or mesh sampling happens mid-gesture.
 */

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

function hashString(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function smoothstep(edge0, edge1, value) {
  const t = clamp01((value - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/* The JS and GLSL hashes/noise below use the same constants so a particle's
 * release threshold matches the mesh shader's erosion front. */
function hash3(x, y, z) {
  const value = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return value - Math.floor(value);
}

function valueNoise(x, y, z) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);
  const lerp = (a, b, t) => a + (b - a) * t;
  const n000 = hash3(ix, iy, iz);
  const n100 = hash3(ix + 1, iy, iz);
  const n010 = hash3(ix, iy + 1, iz);
  const n110 = hash3(ix + 1, iy + 1, iz);
  const n001 = hash3(ix, iy, iz + 1);
  const n101 = hash3(ix + 1, iy, iz + 1);
  const n011 = hash3(ix, iy + 1, iz + 1);
  const n111 = hash3(ix + 1, iy + 1, iz + 1);
  return lerp(
    lerp(lerp(n000, n100, ux), lerp(n010, n110, ux), uy),
    lerp(lerp(n001, n101, ux), lerp(n011, n111, ux), uy),
    uz,
  );
}

function erosionField(x, y, z, seed) {
  const noise = valueNoise(x * 3.1 + seed, y * 3.1 + seed * 1.7, z * 3.1 - seed * 0.6);
  const radial = Math.sqrt(x * x + z * z);
  return clamp01(noise * 0.72 + (y * 0.5 + 0.5) * 0.1 + radial * 0.18);
}

const TEXTURE_SAMPLE_SIZE = 256;
const scratchColor = new THREE.Color();
const scratchVector = new THREE.Vector3();
const scratchVectorB = new THREE.Vector3();
const scratchVectorC = new THREE.Vector3();
const scratchMatrix = new THREE.Matrix3();

function buildTextureSampler(texture, cache) {
  if (!texture) return null;
  if (cache.has(texture.uuid)) return cache.get(texture.uuid);

  const image = texture.image;
  const width = image?.width || image?.videoWidth || 0;
  const height = image?.height || image?.videoHeight || 0;
  if (!width || !height || typeof document === 'undefined') {
    cache.set(texture.uuid, null);
    return null;
  }

  const size = Math.min(TEXTURE_SAMPLE_SIZE, Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    cache.set(texture.uuid, null);
    return null;
  }

  try {
    context.drawImage(image, 0, 0, size, size);
    texture.updateMatrix?.();
    const sampler = {
      pixels: context.getImageData(0, 0, size, size).data,
      size,
      matrix: texture.matrix ? texture.matrix.clone() : null,
    };
    cache.set(texture.uuid, sampler);
    return sampler;
  } catch {
    cache.set(texture.uuid, null);
    return null;
  }
}

function sampleTextureColor(sampler, u, v, out) {
  const { pixels, size, matrix } = sampler;
  let uu = u;
  let vv = v;
  if (matrix) {
    scratchVector.set(u, v, 1).applyMatrix3(matrix);
    uu = scratchVector.x;
    vv = scratchVector.y;
  }
  const wrappedU = ((uu % 1) + 1) % 1;
  const wrappedV = ((1 - vv) % 1 + 1) % 1;
  const x = Math.min(size - 1, Math.max(0, Math.floor(wrappedU * size)));
  const y = Math.min(size - 1, Math.max(0, Math.floor(wrappedV * size)));
  const offset = (y * size + x) * 4;
  const r = pixels[offset] / 255;
  const g = pixels[offset + 1] / 255;
  const b = pixels[offset + 2] / 255;
  const alpha = pixels[offset + 3] / 255;
  scratchColor.setRGB(r, g, b, THREE.SRGBColorSpace);
  out.setRGB(scratchColor.r, scratchColor.g, scratchColor.b);
  if (alpha < 0.35) out.multiplyScalar(alpha / 0.35);
  return out;
}

function uvAttributeFor(geometry, texture) {
  const channel = texture?.channel ?? 0;
  const candidate = channel === 0 ? geometry.getAttribute('uv') : geometry.getAttribute(`uv${channel + 1}`);
  return candidate ?? geometry.getAttribute('uv') ?? null;
}

/**
 * Builds one area-cumulative record per material group. Triangles are read
 * lazily from the source buffers so a one-million-triangle dragon does not
 * need a second full-position copy in memory.
 */
function buildMeshGroups(mesh) {
  const geometry = mesh.geometry;
  const position = geometry.getAttribute('position');
  if (!position) return null;

  const index = geometry.getIndex();
  const total = index ? index.count : position.count;
  const groupDefs = geometry.groups?.length
    ? geometry.groups
    : [{ start: 0, count: total, materialIndex: 0 }];
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const records = [];

  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();

  for (const group of groupDefs) {
    const first = Math.max(0, Math.floor(group.start / 3));
    const last = Math.min(Math.floor(total / 3), Math.floor((group.start + group.count) / 3));
    if (last <= first) continue;
    const count = last - first;
    const cumulative = new Float32Array(count);
    let areaTotal = 0;

    for (let local = 0; local < count; local += 1) {
      const tri = first + local;
      const i0 = index ? index.getX(tri * 3) : tri * 3;
      const i1 = index ? index.getX(tri * 3 + 1) : tri * 3 + 1;
      const i2 = index ? index.getX(tri * 3 + 2) : tri * 3 + 2;
      a.fromBufferAttribute(position, i0);
      b.fromBufferAttribute(position, i1);
      c.fromBufferAttribute(position, i2);
      if (mesh.isSkinnedMesh && mesh.skeleton) {
        mesh.applyBoneTransform(i0, a);
        mesh.applyBoneTransform(i1, b);
        mesh.applyBoneTransform(i2, c);
      }
      ab.subVectors(b, a);
      ac.subVectors(c, a);
      cross.crossVectors(ab, ac);
      areaTotal += cross.length() * 0.5;
      cumulative[local] = areaTotal;
    }

    if (areaTotal <= 1e-9) continue;
    const material = materials[group.materialIndex] ?? materials[0] ?? null;
    records.push({ mesh, triStart: first, count, cumulative, total: areaTotal, material });
  }

  return records.length ? records : null;
}

function pickTriangle(cumulative, count, total, value) {
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cumulative[mid] < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

function spatialOrder(positions, count) {
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) order[i] = i;
  const key = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const o = i * 3;
    const x = positions[o];
    const y = positions[o + 1];
    const z = positions[o + 2];
    const azimuth = Math.atan2(z, x) / (Math.PI * 2) + 0.5;
    const elevation = Math.atan2(y, Math.sqrt(x * x + z * z)) / Math.PI + 0.5;
    key[i] = azimuth * 0.62 + elevation * 0.27 + Math.min(1, Math.sqrt(x * x + y * y + z * z)) * 0.11;
  }
  const keys = Array.from(order, (index) => ({ index, key: key[index] }));
  keys.sort((left, right) => left.key - right.key);
  for (let i = 0; i < count; i += 1) order[i] = keys[i].index;
  return order;
}

/**
 * Samples the real surface of a model/group into deterministic typed arrays.
 * All returned positions are expressed in `referenceFrame` space.
 */
export function sampleModelSurface(
  root,
  particleCount,
  fallbackColor = 0xffffff,
  referenceFrame = root,
  personality = 'swan',
  seed = 1,
) {
  const count = Math.max(1, Math.floor(particleCount));
  const empty = () => ({
    count,
    positions: new Float32Array(count * 3),
    normals: new Float32Array(count * 3),
    colors: new Float32Array(count * 3),
    uvs: new Float32Array(count * 2),
    thresholds: new Float32Array(count),
    rankOrder: new Uint32Array(count),
    radius: 0.2,
  });
  if (!root) return empty();

  root.updateMatrixWorld(true);
  referenceFrame?.updateMatrixWorld(true);
  root.traverse((object) => {
    if (object.isSkinnedMesh) object.skeleton?.update();
  });

  const random = createRandom(seed >>> 0);
  const textureCache = new Map();
  const groups = [];
  let totalArea = 0;
  root.traverse((object) => {
    if (!object.isMesh || !object.visible || !object.geometry) return;
    const built = buildMeshGroups(object);
    if (!built) return;
    for (const record of built) {
      record.start = totalArea;
      groups.push(record);
      totalArea += record.total;
    }
  });

  if (!groups.length || totalArea <= 0) return empty();

  const materialsById = new Map();
  const prepared = groups.map((group) => {
    const material = group.material;
    if (!materialsById.has(material.uuid)) {
      materialsById.set(material.uuid, {
        baseColor: material.color?.clone?.() ?? new THREE.Color(fallbackColor),
        sampler: buildTextureSampler(material.map ?? null, textureCache),
        uv: uvAttributeFor(group.mesh.geometry, material.map),
      });
    }
    return { ...group, appearance: materialsById.get(material.uuid) };
  });

  const out = empty();
  const referenceInverse = referenceFrame
    ? new THREE.Matrix3().getNormalMatrix(referenceFrame.matrixWorld).invert()
    : new THREE.Matrix3();
  const meshNormal = new THREE.Matrix3();
  const color = new THREE.Color();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const world = new THREE.Vector3();

  let radius = 0;
  for (let i = 0; i < count; i += 1) {
    const pick = random() * totalArea;
    let chosen = prepared[prepared.length - 1];
    for (let g = 0; g < prepared.length; g += 1) {
      if (pick <= prepared[g].start + prepared[g].total) {
        chosen = prepared[g];
        break;
      }
    }

    const localPick = Math.min(chosen.total - 1e-6, Math.max(0, pick - chosen.start));
    const tri = pickTriangle(chosen.cumulative, chosen.count, chosen.total, localPick);
    const geometry = chosen.mesh.geometry;
    const index = geometry.getIndex();
    const t = chosen.triStart + tri;
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const position = geometry.getAttribute('position');
    a.fromBufferAttribute(position, i0);
    b.fromBufferAttribute(position, i1);
    c.fromBufferAttribute(position, i2);
    if (chosen.mesh.isSkinnedMesh && chosen.mesh.skeleton) {
      chosen.mesh.applyBoneTransform(i0, a);
      chosen.mesh.applyBoneTransform(i1, b);
      chosen.mesh.applyBoneTransform(i2, c);
    }

    const r1 = Math.sqrt(random());
    const r2 = random();
    const wa = 1 - r1;
    const wb = r1 * (1 - r2);
    const wc = r1 * r2;
    world
      .copy(a).multiplyScalar(wa)
      .addScaledVector(b, wb)
      .addScaledVector(c, wc)
      .applyMatrix4(chosen.mesh.matrixWorld);
    if (referenceFrame) referenceFrame.worldToLocal(world);

    scratchVectorB.subVectors(b, a).cross(scratchVectorC.subVectors(c, a));
    if (scratchVectorB.lengthSq() < 1e-12) scratchVectorB.set(0, 1, 0);
    normal.copy(scratchVectorB).normalize();
    meshNormal.getNormalMatrix(chosen.mesh.matrixWorld);
    normal.applyMatrix3(meshNormal);
    if (referenceFrame) normal.applyMatrix3(referenceInverse).normalize();

    const o = i * 3;
    out.positions[o] = world.x;
    out.positions[o + 1] = world.y;
    out.positions[o + 2] = world.z;
    out.normals[o] = normal.x;
    out.normals[o + 1] = normal.y;
    out.normals[o + 2] = normal.z;
    radius = Math.max(radius, world.length());

    color.copy(chosen.appearance.baseColor);
    if (chosen.appearance.sampler && chosen.appearance.uv) {
      const uv = chosen.appearance.uv;
      const u = uv.getX(i0) * wa + uv.getX(i1) * wb + uv.getX(i2) * wc;
      const v = uv.getY(i0) * wa + uv.getY(i1) * wb + uv.getY(i2) * wc;
      sampleTextureColor(chosen.appearance.sampler, u, v, color);
      color.multiply(chosen.appearance.baseColor);
    }
    const vertexColor = geometry.getAttribute('color');
    if (vertexColor) {
      const c0 = vertexColor.getX(i0) * wa + vertexColor.getX(i1) * wb + vertexColor.getX(i2) * wc;
      const c1 = vertexColor.getY(i0) * wa + vertexColor.getY(i1) * wb + vertexColor.getY(i2) * wc;
      const c2 = vertexColor.getZ(i0) * wa + vertexColor.getZ(i1) * wb + vertexColor.getZ(i2) * wc;
      color.multiply(new THREE.Color(c0, c1, c2));
      if (vertexColor.itemSize === 4) {
        const ca = vertexColor.getW(i0) * wa + vertexColor.getW(i1) * wb + vertexColor.getW(i2) * wc;
        color.multiplyScalar(ca);
      }
    }
    out.colors[o] = color.r;
    out.colors[o + 1] = color.g;
    out.colors[o + 2] = color.b;

    const uv2 = i * 2;
    if (chosen.appearance.uv) {
      const uv = chosen.appearance.uv;
      out.uvs[uv2] = uv.getX(i0) * wa + uv.getX(i1) * wb + uv.getX(i2) * wc;
      out.uvs[uv2 + 1] = uv.getY(i0) * wa + uv.getY(i1) * wb + uv.getY(i2) * wc;
    }
    out.thresholds[i] = erosionField(world.x, world.y, world.z, hashString(personality) % 97);
  }

  out.radius = Math.max(radius, 0.2);
  out.rankOrder = spatialOrder(out.positions, count);
  return out;
}

/** Deterministic, spatially ordered target buffers for one from→to pair. */
export function buildCorrespondence(sourceSet, targetSet) {
  const count = Math.min(sourceSet.count, targetSet.count);
  const result = {
    count,
    positions: new Float32Array(count * 3),
    normals: new Float32Array(count * 3),
    colors: new Float32Array(count * 3),
    uvs: new Float32Array(count * 2),
    radius: targetSet.radius,
  };
  const sourceOrder = sourceSet.rankOrder;
  const targetOrder = targetSet.rankOrder;
  for (let i = 0; i < count; i += 1) {
    const targetIndex = targetOrder[Math.min(i, targetOrder.length - 1)];
    const sourceIndex = sourceOrder[Math.min(i, sourceOrder.length - 1)];
    const o = i * 3;
    const t = targetIndex * 3;
    result.positions[o] = targetSet.positions[t];
    result.positions[o + 1] = targetSet.positions[t + 1];
    result.positions[o + 2] = targetSet.positions[t + 2];
    result.normals[o] = targetSet.normals[t];
    result.normals[o + 1] = targetSet.normals[t + 1];
    result.normals[o + 2] = targetSet.normals[t + 2];
    result.colors[o] = targetSet.colors[t];
    result.colors[o + 1] = targetSet.colors[t + 1];
    result.colors[o + 2] = targetSet.colors[t + 2];
    const p = i * 2;
    const q = targetIndex * 2;
    result.uvs[p] = targetSet.uvs[q];
    result.uvs[p + 1] = targetSet.uvs[q + 1];
    // Keep the source particle's deterministic identity in the QA record.
    result.uvs[p] = Number.isFinite(sourceIndex) ? result.uvs[p] : 0;
  }
  return result;
}

const PARTICLE_PALETTES = Object.freeze({
  swan: Object.freeze([0xeaf8ff, 0xd8e4ef, 0xf3e9d8]),
  snoopy: Object.freeze([0xffe6ae, 0xffd2d2, 0xf6f1e6]),
  flowers: Object.freeze([0xffd2b0, 0xffd9e7, 0xcdeeb8]),
  dragon: Object.freeze([0xffab55, 0xffd08a, 0xe86b3c]),
});

const PARTICLE_DYNAMICS = Object.freeze({
  swan: Object.freeze({ lift: 0.22, swirl: 0.55, curl: 0.05, damp: 1.5, orbit: 0.3, axis: [0.14, 1, 0.2] }),
  snoopy: Object.freeze({ lift: 0.3, swirl: 0.75, curl: 0.08, damp: 1.7, orbit: 0.34, axis: [0.5, 0.75, 0.3] }),
  flowers: Object.freeze({ lift: 0.26, swirl: 0.68, curl: 0.09, damp: 1.6, orbit: 0.38, axis: [0.2, 1, -0.12] }),
  dragon: Object.freeze({ lift: 0.42, swirl: 1.05, curl: 0.13, damp: 1.35, orbit: 0.44, axis: [0.36, 0.86, 0.36] }),
});

const LAYER_SHAPES = Object.freeze({
  swan: Object.freeze({
    micro: [PARTICLE_SHAPES.mote, PARTICLE_SHAPES.mote],
    medium: [PARTICLE_SHAPES.mote, PARTICLE_SHAPES.mote, PARTICLE_SHAPES.feather],
    signature: [PARTICLE_SHAPES.spark, PARTICLE_SHAPES.filament],
  }),
  snoopy: Object.freeze({
    micro: [PARTICLE_SHAPES.mote, PARTICLE_SHAPES.spark],
    medium: [PARTICLE_SHAPES.mote, PARTICLE_SHAPES.mote, PARTICLE_SHAPES.shard],
    signature: [PARTICLE_SHAPES.paw, PARTICLE_SHAPES.spark],
  }),
  flowers: Object.freeze({
    micro: [PARTICLE_SHAPES.mote, PARTICLE_SHAPES.mote],
    medium: [PARTICLE_SHAPES.mote, PARTICLE_SHAPES.petal, PARTICLE_SHAPES.mote],
    signature: [PARTICLE_SHAPES.spark, PARTICLE_SHAPES.filament],
  }),
  dragon: Object.freeze({
    micro: [PARTICLE_SHAPES.mote, PARTICLE_SHAPES.mote],
    medium: [PARTICLE_SHAPES.mote, PARTICLE_SHAPES.mote, PARTICLE_SHAPES.scale],
    signature: [PARTICLE_SHAPES.ember, PARTICLE_SHAPES.filament],
  }),
});

const LAYER_DEFS = Object.freeze([
  Object.freeze({ name: 'micro', ratio: 0.35, blending: THREE.NormalBlending, glow: 0.9, opacity: 0.7 }),
  Object.freeze({ name: 'medium', ratio: 0.6, blending: THREE.NormalBlending, glow: 0.9, opacity: 0.85 }),
  Object.freeze({ name: 'signature', ratio: 0.05, blending: THREE.AdditiveBlending, glow: 0.6, opacity: 0.35 }),
]);

function layerForIndex(index) {
  const slot = index % 20;
  if (slot < 7) return 0;
  if (slot < 19) return 1;
  return 2;
}

/**
 * One deterministic particle pool with three visual families. Micro and
 * signature motes are additive; medium surface fragments use normal alpha
 * blending so they read as pieces of the original material, not glow dust.
 */
export class ParticleTransitionController {
  constructor({ particleCount = 20000, personality = 'swan', atlasTexture = null, pixelRatio = 1 } = {}) {
    this.count = Math.max(3000, Math.min(24000, Math.floor(particleCount)));
    this.personality = 'swan';
    this.random = createRandom(0x51ade);
    this.dynamics = PARTICLE_DYNAMICS.swan;
    this.accent = new THREE.Color(PARTICLE_PALETTES.swan[0]);
    this.mode = 'idle';
    this.hideUnreleased = false;
    this.hasSource = false;
    this.radius = 1;
    this.density = 1;
    this.elapsed = 0;

    const count = this.count;
    this.sourcePositions = new Float32Array(count * 3);
    this.sourceNormals = new Float32Array(count * 3);
    this.sourceColors = new Float32Array(count * 3);
    this.sourceThresholds = new Float32Array(count);
    this.targetPositions = new Float32Array(count * 3);
    this.targetNormals = new Float32Array(count * 3);
    this.targetColors = new Float32Array(count * 3);
    this.positions = new Float32Array(count * 3);
    this.colors = new Float32Array(count * 3);
    this.velocities = new Float32Array(count * 3);
    this.seeds = new Float32Array(count);
    this.scatterRanks = new Float32Array(count);
    this.sourceYNorm = new Float32Array(count).fill(0.5);
    this.thresholdRanks = new Float32Array(count);
    this.diffuseDirs = new Float32Array(count * 3);
    this.baseSizes = new Float32Array(count);
    this.sizes = new Float32Array(count);
    this.alphas = new Float32Array(count);
    this.spins = new Float32Array(count);
    this.revealRank = new Float32Array(count);
    this.layerOf = new Uint8Array(count);

    const layerCounts = [0, 0, 0];
    for (let i = 0; i < count; i += 1) this.layerOf[i] = layerForIndex(i), layerCounts[layerForIndex(i)] += 1;
    this.layers = LAYER_DEFS.map((definition, index) => {
      const layerCount = layerCounts[index];
      const indices = new Uint32Array(layerCount);
      let cursor = 0;
      for (let i = 0; i < count; i += 1) {
        if (layerForIndex(i) === index) indices[cursor++] = i;
      }
      return {
        ...definition,
        count: layerCount,
        indices,
        positions: new Float32Array(layerCount * 3),
        colors: new Float32Array(layerCount * 3),
        sizes: new Float32Array(layerCount),
        alphas: new Float32Array(layerCount),
        spins: new Float32Array(layerCount),
        shapes: new Float32Array(layerCount),
        drawCount: layerCount,
      };
    });

    for (let i = 0; i < count; i += 1) {
      const randomValue = this.random();
      this.seeds[i] = randomValue * Math.PI * 2;
      // Uniform scatter rank in [0,1), independent of position: pinch
      // separation releases this fraction of fragments evenly over the
      // whole silhouette instead of in noise-field patches.
      const hash = Math.sin(randomValue * 127.1 + 311.7) * 43758.5453;
      this.scatterRanks[i] = hash - Math.floor(hash);
      // Seeded diffusion direction: smoke spreads from the silhouette in
      // every direction, so dense extremities (beak, feet, wing tips)
      // blur into the cloud instead of surviving as rigid scaled clumps.
      const theta = randomValue * Math.PI * 2;
      const phi = Math.acos(2 * ((randomValue * 997.3) % 1) - 1);
      const sinPhi = Math.sin(phi);
      this.diffuseDirs[i * 3] = sinPhi * Math.cos(theta);
      this.diffuseDirs[i * 3 + 1] = Math.cos(phi);
      this.diffuseDirs[i * 3 + 2] = sinPhi * Math.sin(theta);
      const layer = this.layerOf[i];
      // World-unit stamp radii. The reference dissolve is soft, visible
      // pieces of the form's own surface, not dust: at 5 world units of depth
      // a 0.05 stamp covers ~8 px, and the three families grade from micro
      // grain to signature fragments.
      const base = layer === 0 ? 0.02 : layer === 1 ? 0.05 : 0.09;
      const range = layer === 0 ? 0.02 : layer === 1 ? 0.045 : 0.06;
      this.baseSizes[i] = base + randomValue * range;
    }

    this.atlasTexture = atlasTexture ?? createParticleAtlas();
    this.ownsAtlas = !atlasTexture;
    this.points = new THREE.Group();
    this.points.name = 'arcane-transition-particles';

    for (const layer of this.layers) {
      const geometry = new THREE.BufferGeometry();
      const makeAttribute = (array, itemSize) => {
        const attribute = new THREE.BufferAttribute(array, itemSize);
        attribute.setUsage(THREE.DynamicDrawUsage);
        return attribute;
      };
      geometry.setAttribute('position', makeAttribute(layer.positions, 3));
      geometry.setAttribute('aColor', makeAttribute(layer.colors, 3));
      geometry.setAttribute('aSize', makeAttribute(layer.sizes, 1));
      geometry.setAttribute('aAlpha', makeAttribute(layer.alphas, 1));
      geometry.setAttribute('aShape', makeAttribute(layer.shapes, 1));
      geometry.setAttribute('aSpin', makeAttribute(layer.spins, 1));
      geometry.setDrawRange(0, layer.count);
      const material = new THREE.ShaderMaterial({
        uniforms: {
          uAtlas: { value: this.atlasTexture },
          uOpacity: { value: 0 },
          uGlow: { value: layer.glow },
          uPixelRatio: { value: pixelRatio },
        },
        vertexShader: TRANSITION_VERTEX_SHADER,
        fragmentShader: TRANSITION_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        depthTest: true,
        blending: layer.blending,
      });
      const points = new THREE.Points(geometry, material);
      points.name = `arcane-transition-${layer.name}`;
      points.frustumCulled = false;
      points.visible = false;
      points.renderOrder = layer.index === 1 ? 3 : 4;
      layer.geometry = geometry;
      layer.material = material;
      layer.points = points;
      this.points.add(points);
    }
    this.points.visible = false;
    this.setPersonality(personality);
  }

  setPixelRatio(ratio) {
    for (const layer of this.layers) layer.material.uniforms.uPixelRatio.value = ratio;
  }

  setDensity(factor) {
    const next = Number.isFinite(factor) ? Math.max(0.2, Math.min(1, factor)) : 1;
    this.density = next;
    let drawn = 0;
    for (const layer of this.layers) {
      layer.drawCount = Math.max(1, Math.round(layer.count * next));
      layer.geometry.setDrawRange(0, layer.drawCount);
      drawn += layer.drawCount;
    }
    return drawn;
  }

  setPersonality(personality) {
    const resolved = LAYER_SHAPES[personality] ? personality : 'swan';
    if (this.shapesInitialized && resolved === this.personality) return;
    this.personality = resolved;
    this.dynamics = PARTICLE_DYNAMICS[resolved];
    this.accent.setHex(PARTICLE_PALETTES[resolved][0]);
    const shapes = LAYER_SHAPES[resolved];
    for (const layer of this.layers) {
      const palette = shapes[layer.name];
      for (let local = 0; local < layer.count; local += 1) {
        const global = layer.indices[local];
        layer.shapes[local] = palette[Math.floor(this.seeds[global] * 1.618) % palette.length];
      }
      layer.geometry.attributes.aShape.needsUpdate = true;
    }
    this.shapesInitialized = true;
  }

  setSource(samples) {
    if (!samples?.positions?.length) return false;
    const count = Math.min(this.count, samples.count ?? Math.floor(samples.positions.length / 3));
    this.sourcePositions.set(samples.positions.subarray(0, count * 3));
    if (samples.normals) {
      this.sourceNormals.set(samples.normals.subarray(0, count * 3));
    } else {
      this.sourceNormals.fill(0, 0, count * 3);
      for (let i = 0; i < count; i += 1) this.sourceNormals[i * 3 + 1] = 1;
    }
    if (samples.colors) this.sourceColors.set(samples.colors.subarray(0, count * 3));
    else this.sourceColors.fill(1, 0, count * 3);
    if (samples.thresholds) this.sourceThresholds.set(samples.thresholds.subarray(0, count));
    else this.sourceThresholds.fill(0.5);
    this.radius = Math.max(samples.radius ?? 1, 0.2);
    // Normalized source height (0=lowest sample, 1=highest): bottom
    // fragments (feet/base) are rank-based extremities even when their
    // radial distance is unremarkable.
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < count; i += 1) {
      const y = this.sourcePositions[i * 3 + 1];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const spanY = Math.max(maxY - minY, 0.001);
    for (let i = 0; i < count; i += 1) {
      this.sourceYNorm[i] = (this.sourcePositions[i * 3 + 1] - minY) / spanY;
    }
    // Threshold percentile ranks: releasing by rank spreads the dissolve
    // uniformly over the whole progress range (no mid-progress cliff from
    // the concentrated 0.3-0.6 threshold band).
    const orderByThreshold = Array.from({ length: count }, (_, i) => i)
      .sort((a, b) => this.sourceThresholds[a] - this.sourceThresholds[b]);
    for (let rank = 0; rank < count; rank += 1) {
      this.thresholdRanks[orderByThreshold[rank]] = count > 1 ? rank / (count - 1) : 0;
    }
    this.hasSource = true;
    return true;
  }

  setTarget(samples) {
    if (!samples?.positions?.length) return false;
    const count = Math.min(this.count, samples.count ?? Math.floor(samples.positions.length / 3));
    this.targetPositions.set(samples.positions.subarray(0, count * 3));
    if (samples.normals) this.targetNormals.set(samples.normals.subarray(0, count * 3));
    else this.targetNormals.fill(0);
    if (samples.colors) this.targetColors.set(samples.colors.subarray(0, count * 3));
    else this.targetColors.fill(1, 0, count * 3);
    let maxRadius = 0.001;
    for (let i = 0; i < count; i += 1) {
      const o = i * 3;
      maxRadius = Math.max(
        maxRadius,
        Math.hypot(this.targetPositions[o], this.targetPositions[o + 1], this.targetPositions[o + 2]),
      );
    }
    for (let i = 0; i < count; i += 1) {
      const o = i * 3;
      const distance = Math.hypot(this.targetPositions[o], this.targetPositions[o + 1], this.targetPositions[o + 2]);
      // Outer-shell samples resolve first; interior detail follows.
      this.revealRank[i] = Math.min(1, distance / maxRadius);
    }
    return true;
  }

  setVisible(visible) {
    this.points.visible = visible;
    for (const layer of this.layers) layer.points.visible = visible;
  }

  beginDisintegrate() {
    if (!this.hasSource) return false;
    this.mode = 'disintegrate';
    this.elapsed = 0;
    this.setVisible(true);
    this.positions.set(this.sourcePositions);
    this.colors.set(this.sourceColors);
    this.alphas.fill(0);
    this.sizes.set(this.baseSizes);
    this.spins.fill(0);
    for (let i = 0; i < this.count; i += 1) {
      const o = i * 3;
      this.velocities[o] = this.sourceNormals[o] * 0.01;
      this.velocities[o + 1] = this.sourceNormals[o + 1] * 0.01;
      this.velocities[o + 2] = this.sourceNormals[o + 2] * 0.01;
    }
    this.flush();
    return true;
  }

  beginFlow() {
    this.mode = 'flow';
    this.elapsed = 0;
    this.setVisible(true);
    return true;
  }

  beginHold() {
    this.mode = 'hold';
    this.setVisible(true);
    return true;
  }

  beginMaterialize() {
    this.mode = 'materialize';
    this.elapsed = 0;
    this.setVisible(true);
    return true;
  }

  beginSettle() {
    this.mode = 'settle';
    this.elapsed = 0;
    this.setVisible(true);
    return true;
  }

  flush() {
    for (const layer of this.layers) {
      for (let local = 0; local < layer.count; local += 1) {
        const global = layer.indices[local];
        const o = global * 3;
        const p = local * 3;
        layer.positions[p] = this.positions[o];
        layer.positions[p + 1] = this.positions[o + 1];
        layer.positions[p + 2] = this.positions[o + 2];
        layer.colors[p] = this.colors[o];
        layer.colors[p + 1] = this.colors[o + 1];
        layer.colors[p + 2] = this.colors[o + 2];
        layer.sizes[local] = this.sizes[global];
        layer.alphas[local] = this.alphas[global];
        layer.spins[local] = this.spins[global];
      }
      const attributes = layer.geometry.attributes;
      attributes.position.needsUpdate = true;
      attributes.aColor.needsUpdate = true;
      attributes.aSize.needsUpdate = true;
      attributes.aAlpha.needsUpdate = true;
      attributes.aSpin.needsUpdate = true;
    }
  }

  update(mode, progress, elapsed, delta = 1 / 60, anchorLocal = null, cubeBounds = null) {
    if (!this.points.visible || !this.hasSource) return;
    this.mode = mode;
    this.elapsed = elapsed;
    const dt = Number.isFinite(delta) ? Math.max(0, Math.min(delta, 0.05)) : 0;
    const clamped = clamp01(progress);
    const dynamics = this.dynamics;
    const radius = this.radius;
    // Pinch dissolve drives progress from finger separation, so map it more
    // directly onto the release field: the first separation visibly sheds
    // the low-threshold regions instead of waiting for mid-smoothstep.
    // Non-pinch dissolve maps progress near-linearly onto the threshold
    // field (whose mass sits at 0.3-0.6): a smoothstep(0,0.8) front-loads
    // that whole band into a mid-progress cliff.
    const dissolve = mode === 'disintegrate'
      ? clamp01(clamped * (this.hideUnreleased ? 1.25 : 1.15))
      : smoothstep(0, 0.8, clamped);
    const eased = mode === 'disintegrate'
      ? dissolve
      : clamped < 0.5
        ? 4 * clamped ** 3
        : 1 - (-2 * clamped + 2) ** 3 / 2;

    const center = scratchVector.set(0, 0, 0);
    if (anchorLocal) {
      center.set(anchorLocal.x, anchorLocal.y, anchorLocal.z).multiplyScalar(0.22);
      if (center.length() > radius * 0.55) center.setLength(radius * 0.55);
    }
    const axis = scratchVectorC.set(...dynamics.axis).normalize();
    const centerX = center.x;
    const centerY = center.y;
    const centerZ = center.z;
    const axisX = axis.x;
    const axisY = axis.y;
    const axisZ = axis.z;
    const accent = this.accent;

    for (let i = 0; i < this.count; i += 1) {
      const o = i * 3;
      const seed = this.seeds[i];
      const layer = this.layerOf[i];
      const sx = this.sourcePositions[o];
      const sy = this.sourcePositions[o + 1];
      const sz = this.sourcePositions[o + 2];
      const nx = this.sourceNormals[o];
      const ny = this.sourceNormals[o + 1];
      const nz = this.sourceNormals[o + 2];
      const threshold = this.hideUnreleased ? this.scatterRanks[i] : this.thresholdRanks[i];
      let x = this.positions[o];
      let y = this.positions[o + 1];
      let z = this.positions[o + 2];
      let vx = this.velocities[o];
      let vy = this.velocities[o + 1];
      let vz = this.velocities[o + 2];
      let r = this.sourceColors[o];
      let g = this.sourceColors[o + 1];
      let b = this.sourceColors[o + 2];
      let alpha = 1;
      let sizeScale = 1;

      const release = mode === 'disintegrate'
        ? smoothstep(threshold * 0.9, threshold * 0.9 + 0.1, dissolve)
        : 1;
      if (release <= 0.001) {
        const shimmer = Math.sin(elapsed * 7 + seed) * 0.5 + 0.5;
        this.positions[o] = sx + nx * shimmer * 0.0025;
        this.positions[o + 1] = sy + ny * shimmer * 0.0025;
        this.positions[o + 2] = sz + nz * shimmer * 0.0025;
        this.velocities[o] *= 0.8;
        this.velocities[o + 1] *= 0.8;
        this.velocities[o + 2] *= 0.8;
        this.colors[o] = r;
        this.colors[o + 1] = g;
        this.colors[o + 2] = b;
        // Pinch dissolve: unreleased fragments stay invisible until their
        // turn, so separation reads as sparse emergence from the surface
        // rather than a complete particle copy of the hidden mesh.
        this.alphas[i] = this.hideUnreleased ? 0 : 0.035 + shimmer * 0.045;
        this.sizes[i] = this.baseSizes[i] * 0.6;
        this.spins[i] += dt * 0.2;
        continue;
      }

      const dx = x - centerX;
      const dy = y - centerY;
      const dz = z - centerZ;
      const tx = axisY * dz - axisZ * dy;
      const ty = axisZ * dx - axisX * dz;
      const tz = axisX * dy - axisY * dx;
      const tangentLength = Math.max(0.001, Math.hypot(tx, ty, tz));
      const curlX = Math.sin(y * 4.3 + seed * 1.7 + elapsed * 0.6);
      const curlY = Math.cos(z * 3.7 - seed + elapsed * 0.5);
      const curlZ = Math.sin(x * 4.1 + seed * 0.8 - elapsed * 0.45);

      let ax = 0;
      let ay = 0;
      let az = 0;
      let damping = dynamics.damp;
      let speedLimit = radius * 1.4;

      if (mode === 'disintegrate') {
        const lift = dynamics.lift * (1 - eased * 0.55) * (0.55 + ((seed * 0.159) % 1))
          * (this.hideUnreleased ? 1.0 : 1.15);
        ax = nx * lift + (tx / tangentLength) * dynamics.swirl * 0.12 + curlX * dynamics.curl * release;
        ay = ny * lift + (ty / tangentLength) * dynamics.swirl * 0.12 + curlY * dynamics.curl * release;
        az = nz * lift + (tz / tangentLength) * dynamics.swirl * 0.12 + curlZ * dynamics.curl * release;
        if (this.personality === 'swan') ay += 0.05;
        if (this.personality === 'dragon') ay += 0.09;
        if (this.personality === 'flowers') ay -= 0.025;
        damping = 1.9;
        // Reference dissolve: the form blooms into soft coloured smoke that
        // expands to fill the cube (non-pinch). Pinch fragments stay compact
        // and surface-hugging so separation reads as shedding.
        speedLimit = radius * (this.hideUnreleased ? 0.65 : 1.8);
        if (!this.hideUnreleased) {
          // Spring toward the scaled-up silhouette: the cloud volumerically
          // expands from the form's own shape (uniform density, fragments
          // stay in anatomical relationship) instead of accelerating to the
          // cube faces and plastering against them.
          const grow = 1 + 0.85 * eased;
          const spring = 3.2 * eased;
          const spread = eased * radius * 0.55;
          ax += (sx * grow + this.diffuseDirs[o] * spread - x) * spring;
          ay += (sy * grow + this.diffuseDirs[o + 1] * spread - y) * spring;
          az += (sz * grow + this.diffuseDirs[o + 2] * spread - z) * spring;
        }
        // Lift the released particles toward a neutral warm white. Their
        // albedo carries the model's own shading, so thin dark features (the
        // swan's neck) dissolved into near-black specks against the black
        // backdrop and the head looked detached. The lift keeps the silhouette
        // continuous without tinting it.
        // Smoke keeps the object's own saturated colours (reference: red
        // dragon -> red smoke, blue butterfly -> blue smoke): non-pinch
        // particles tint toward the object's accent only, never white.
        // The pinch path lifts toward warm white for neck legibility.
        if (this.hideUnreleased) {
          const tint = 0.34 + eased * 0.12;
          const warm = 0.97;
          r = r * (1 - tint) + Math.max(accent.r, warm) * tint;
          g = g * (1 - tint) + Math.max(accent.g, warm * 0.96) * tint;
          b = b * (1 - tint) + Math.max(accent.b, warm * 0.9) * tint;
        } else {
          const tint = eased * 0.05;
          r = r * (1 - tint) + accent.r * tint;
          g = g * (1 - tint) + accent.g * tint;
          b = b * (1 - tint) + accent.b * tint;
        }
        alpha = release * (0.45 + 0.28 * ((seed * 0.318) % 1));
        // Pinch emergence reads sparse: overlapping stamps at full alpha
        // saturate into a solid core even when most fragments are unreleased.
        // Smaller stamps break the core up, and alpha fades as separation
        // completes so later frames disperse instead of intensifying.
        if (this.hideUnreleased) alpha *= 0.8 * Math.min(1, 0.30 / (0.10 + eased));
        // Slightly larger stamps keep thin anatomy connected: the swan's
        // neck has few samples, so small stamps left a black gap between the
        // head cluster and the body.
        // Smoke puffs grow as they expand; pinch fragments stay small.
        // Smoke: large soft stamps at low alpha accumulate into translucent
        // puffs (aSize ~0.07 world is only ~10px on screen - far too small
        // to read as smoke, however many there are). Signature sparks stay
        // comparatively small so they read as embers inside the cloud.
        sizeScale = this.hideUnreleased
          ? (1.05 + release * 0.3) * 0.45
          : (2.4 + eased * 1.8) * (layer === 2 ? 0.25 : 1);
        if (!this.hideUnreleased) {
          alpha *= 0.16 * (1 - 0.55 * eased);
          // Higher fragments (neck/head) carry identity longest: boost them
          // so the strand remains traceable after the mesh has faded.
          alpha *= 1 + this.sourceYNorm[i] * 0.9;
          // Extremity fragments (beak, feet, wing tips) fade into the cloud
          // instead of surviving as hard chips at the cube corners.
          const extremity = Math.max(
            smoothstep(0.55, 0.95, Math.hypot(sx, sy, sz) / radius),
            smoothstep(0.75, 0.95, 1 - this.sourceYNorm[i]),
          );
          alpha *= 1 - extremity * smoothstep(0.3, 0.9, eased) * 0.97;
          sizeScale *= 1 - extremity * 0.65;
          // Signature sparks must dissolve INTO the smoke, not persist as
          // hard detached chunks (beak/feet/wing tips).
          if (layer === 2) alpha *= 0.35;
        }
      } else if (mode === 'flow' || mode === 'hold') {
        // Keep the cloud's own silhouette. A fixed orbit radius pulled every
        // particle onto a small sphere and turned the swan into a featureless
        // cotton ball between dissolve and materialize; the reference cloud
        // holds the form it came from. Only a restrained tangential drift and
        // curl act here, with the outer clamp below keeping it cohesive.
        ax = (tx / tangentLength) * dynamics.swirl * 0.22 + curlX * dynamics.curl * 0.32;
        ay = (ty / tangentLength) * dynamics.swirl * 0.18 + curlY * dynamics.curl * 0.3;
        az = (tz / tangentLength) * dynamics.swirl * 0.22 + curlZ * dynamics.curl * 0.34;
        damping = 2.4;
        speedLimit = radius * 0.32;
        const pulse = Math.sin(elapsed * 2.4 + seed) * 0.5 + 0.5;
        const tint = 0.12 + pulse * 0.06;
        r = r * (1 - tint) + accent.r * tint;
        g = g * (1 - tint) + accent.g * tint;
        b = b * (1 - tint) + accent.b * tint;
        alpha = 0.5 + pulse * 0.1;
        sizeScale = 1 + pulse * 0.1;
        if (!this.hideUnreleased) {
          alpha *= layer === 2 ? 0.04 : 0.10;
          alpha *= 1 + this.sourceYNorm[i] * 0.9;
          sizeScale *= layer === 2 ? 0.9 : 3.8;
          const extremityFlow = Math.max(
            smoothstep(0.55, 0.95, Math.hypot(sx, sy, sz) / radius),
            smoothstep(0.75, 0.95, 1 - this.sourceYNorm[i]),
          );
          alpha *= 1 - extremityFlow * 0.9;
          sizeScale *= 1 - extremityFlow * 0.65;
        }
        // Pinch lifecycle continues into the cloud: same reduced stamps and
        // dimming, so completion does not pop back to full brightness/size.
        if (this.hideUnreleased) {
          alpha *= 0.22;
          sizeScale *= 0.58;
        }
      } else {
        const txPos = this.targetPositions[o];
        const tyPos = this.targetPositions[o + 1];
        const tzPos = this.targetPositions[o + 2];
        const converge = mode === 'materialize'
          ? smoothstep(0.02, 0.6, eased)
          : 1;
        const attraction = mode === 'materialize' ? 6.5 + converge * 8 : 12;
        const swirlStrength = dynamics.swirl * (1 - converge) * 0.45;
        ax = (txPos - x) * attraction + (tx / tangentLength) * swirlStrength + curlX * dynamics.curl * (1 - converge);
        ay = (tyPos - y) * attraction + (ty / tangentLength) * swirlStrength + curlY * dynamics.curl * (1 - converge);
        az = (tzPos - z) * attraction + (tz / tangentLength) * swirlStrength + curlZ * dynamics.curl * (1 - converge);
        damping = mode === 'materialize' ? 1.8 + converge * 4 : 8;
        speedLimit = radius * (1.6 - converge * 0.8);
        const targetMix = mode === 'materialize' ? smoothstep(0.08, 0.86, converge) : 1;
        const carry = 1 - targetMix;
        r = this.targetColors[o] * targetMix + (r * 0.78 + accent.r * 0.22) * carry;
        g = this.targetColors[o + 1] * targetMix + (g * 0.78 + accent.g * 0.22) * carry;
        b = this.targetColors[o + 2] * targetMix + (b * 0.78 + accent.b * 0.22) * carry;
        const delay = (1 - this.revealRank[i]) * 0.3;
        const reveal = smoothstep(delay, delay + 0.32, converge);
        // Faint while the particles are still in transit, then resolve into
        // the incoming surface. A high early alpha read as a solid cotton
        // ball instead of a form assembling.
        alpha = mode === 'materialize'
          ? 0.05 + reveal * 0.4
          : 1 - eased;
        // Smaller stamps while assembling keep the incoming surface readable
        // instead of burying it under a white particle mass.
        sizeScale = mode === 'materialize' ? 0.8 - converge * 0.18 : 0.9 - eased * 0.3;
      }

      if (dt > 0) {
        vx = (vx + ax * dt) * Math.exp(-damping * dt);
        vy = (vy + ay * dt) * Math.exp(-damping * dt);
        vz = (vz + az * dt) * Math.exp(-damping * dt);
        const speed = Math.hypot(vx, vy, vz);
        if (speed > speedLimit) {
          const scale = speedLimit / speed;
          vx *= scale;
          vy *= scale;
          vz *= scale;
        }
        x += vx * dt;
        y += vy * dt;
        z += vz * dt;
      }

      // Keep the living field inside the interaction volume. Pinch fragments
      // stay on a tight sphere around the former form; smoke fills the cube
      // volume, so it is clamped per-axis to cube-like proportions instead
      // (a sphere generous enough to fill the faces spills at the corners).
      if (this.hideUnreleased) {
        const fromCenter = Math.hypot(x - centerX, y - centerY, z - centerZ);
        const limit = radius * 0.95;
        if (fromCenter > limit) {
          const pull = (fromCenter - limit) / fromCenter;
          x += (centerX - x) * pull;
          y += (centerY - y) * pull;
          z += (centerZ - z) * pull;
          vx *= 0.86;
          vy *= 0.86;
          vz *= 0.86;
        }
      } else if (cubeBounds) {
        // Clamp to the actual cube volume (local space), with a small margin
        // so smoke fills the faces without crossing them.
        const m = 0.94;
        if (x - cubeBounds.cx > cubeBounds.hx * m) { x = cubeBounds.cx + cubeBounds.hx * m; vx = Math.min(vx, 0); }
        else if (cubeBounds.cx - x > cubeBounds.hx * m) { x = cubeBounds.cx - cubeBounds.hx * m; vx = Math.max(vx, 0); }
        if (y - cubeBounds.cy > cubeBounds.hy * m) { y = cubeBounds.cy + cubeBounds.hy * m; vy = Math.min(vy, 0); }
        else if (cubeBounds.cy - y > cubeBounds.hy * m) { y = cubeBounds.cy - cubeBounds.hy * m; vy = Math.max(vy, 0); }
        if (z - cubeBounds.cz > cubeBounds.hz * m) { z = cubeBounds.cz + cubeBounds.hz * m; vz = Math.min(vz, 0); }
        else if (cubeBounds.cz - z > cubeBounds.hz * m) { z = cubeBounds.cz - cubeBounds.hz * m; vz = Math.max(vz, 0); }
      } else {
        const limX = radius * 1.9;
        const limY = radius * 1.75;
        const limZ = radius * 1.25;
        if (x - centerX > limX) { x = centerX + limX; vx = Math.min(vx, 0); }
        else if (centerX - x > limX) { x = centerX - limX; vx = Math.max(vx, 0); }
        if (y - centerY > limY) { y = centerY + limY; vy = Math.min(vy, 0); }
        else if (centerY - y > limY) { y = centerY - limY; vy = Math.max(vy, 0); }
        if (z - centerZ > limZ) { z = centerZ + limZ; vz = Math.min(vz, 0); }
        else if (centerZ - z > limZ) { z = centerZ - limZ; vz = Math.max(vz, 0); }
      }

      this.positions[o] = x;
      this.positions[o + 1] = y;
      this.positions[o + 2] = z;
      this.velocities[o] = vx;
      this.velocities[o + 1] = vy;
      this.velocities[o + 2] = vz;
      this.colors[o] = r;
      this.colors[o + 1] = g;
      this.colors[o + 2] = b;
      this.alphas[i] = clamp01(alpha);
      this.sizes[i] = this.baseSizes[i] * sizeScale;
      if (layer !== 0) this.spins[i] += dt * (0.5 + ((seed * 0.137) % 1) * 1.4) * (mode === 'flow' ? 1.8 : 1);
    }

    for (const layer of this.layers) {
      layer.material.uniforms.uOpacity.value =
        mode === 'settle' ? Math.max(0, 1 - eased * 1.1) : layer.opacity;
    }
    this.flush();
  }

  finish() {
    this.mode = 'idle';
    this.hideUnreleased = false;
    this.setVisible(false);
    for (const layer of this.layers) layer.material.uniforms.uOpacity.value = 0;
    this.hasSource = false;
  }

  getStats() {
    return {
      capacity: this.count,
      drawn: this.layers.reduce((sum, layer) => sum + layer.drawCount, 0),
      density: this.density,
      layers: this.layers.map((layer) => ({
        name: layer.name,
        capacity: layer.count,
        drawn: layer.drawCount,
        blending: layer.blending === THREE.AdditiveBlending ? 'additive' : 'normal',
      })),
      personality: this.personality,
      mode: this.mode,
    };
  }

  dispose() {
    for (const layer of this.layers) {
      layer.geometry.dispose();
      layer.material.dispose();
      layer.points.removeFromParent();
    }
    if (this.ownsAtlas) this.atlasTexture.dispose();
    this.points.removeFromParent();
  }
}
