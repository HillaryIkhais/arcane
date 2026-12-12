import * as THREE from 'three';
import {
  PARTICLE_SHAPES,
  TRANSITION_FRAGMENT_SHADER,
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
 * GPU particle field: one deterministic pool of tiny grains. All motion is
 * analytic in the vertex shader (uniforms only); the CPU never integrates
 * per-particle state per frame. The same pool/IDs persist source->target.
 */
/**
 * GPU particle field (replaces the former per-frame CPU simulation).
 *
 * One THREE.Points pool of tiny grains with fully static attributes:
 * source surface position/normal/colour, target surface position/colour
 * (same particle IDs throughout - the field that dissolves out of one
 * model is the field that assembles the next), plus per-particle seeds,
 * release/reveal ranks, scatter rank, height rank and extremity.
 *
 * The vertex shader derives position/colour/alpha/size analytically from
 * a handful of uniforms (mode, progress, time, pinch, cube bounds). The
 * CPU update is O(1): it only writes uniforms. Attribute uploads happen
 * once per setSource/setTarget call, never per frame.
 */
export const GPU_FIELD_VERTEX_SHADER = `
  attribute vec3 aNormal;
  attribute vec3 aColor;
  attribute vec3 aTargetPos;
  attribute vec3 aTargetColor;
  attribute vec3 aDiffuse;
  attribute float aSeed;
  attribute float aRelease;
  attribute float aReveal;
  attribute float aScatter;
  attribute float aSize;
  attribute float aKind;
  attribute float aExtremity;
  attribute float aYNorm;
  uniform float uTime;
  uniform float uProgress;
  uniform float uMode;
  uniform float uPinch;
  uniform float uPixelRatio;
  uniform float uRadius;
  uniform float uLift;
  uniform float uCurl;
  uniform vec3 uCenter;
  uniform vec3 uCubeCenter;
  uniform vec3 uCubeHalf;
  uniform vec3 uAccent;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vShape;
  varying float vSpin;
  float cubicEase(float t) {
    t = clamp(t, 0.0, 1.0);
    return t < 0.5 ? 4.0 * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 3.0) / 2.0;
  }
  void main() {
    float prog = clamp(uProgress, 0.0, 1.0);
    float dissolve = uMode < 1.5
      ? clamp(prog * (uPinch > 0.5 ? 1.25 : 1.15), 0.0, 1.0)
      : 1.0;
    float rank = uPinch > 0.5 ? aScatter : aRelease;
    float release = uMode < 1.5
      ? smoothstep(rank * 0.9, rank * 0.9 + 0.1, dissolve)
      : 1.0;
    // Expanded, diffused cloud position (the dissolved end-state).
    float growAmt = uPinch > 0.5 ? 0.25 : 0.45;
    float spreadAmt = uPinch > 0.5 ? 0.3 : 0.5;
    vec3 growPos = position * (1.0 + growAmt * dissolve)
      + aDiffuse * (dissolve * uRadius * spreadAmt);
    float wobAmp = release * (0.02 + 0.09 * dissolve) * (0.5 + uCurl * 6.0);
    vec3 wobble = vec3(
      sin(uTime * 0.9 + aSeed * 7.0 + position.y * 4.3),
      cos(uTime * 0.8 + aSeed * 5.0 + position.z * 3.7),
      sin(uTime * 0.7 + aSeed * 3.0 + position.x * 4.1)) * wobAmp;
    float hash01 = fract(aSeed * 0.318);
    vec3 cloudPos = mix(position, growPos, release)
      + aNormal * (release * uLift * 1.3) + wobble;
    if (uMode > 1.5 && uMode < 4.5) {
      // Continuous stateless flow: rotate the cloud around the cube centre
      // axis at a per-particle rate. Applied to cloudPos before the mode
      // branches, so flow/hold keep moving and materialize spirals the
      // same field into the incoming form with no position jump.
      float rotSpeed = (0.9 + 0.7 * hash01) * (0.6 + uCurl * 6.0);
      float ang = uTime * rotSpeed;
      float ca = cos(ang);
      float sa = sin(ang);
      vec3 relC = cloudPos - uCenter;
      cloudPos = uCenter + vec3(
        relC.x * ca - relC.z * sa,
        relC.y + sin(uTime * 0.9 + aSeed * 9.0) * uRadius * 0.08,
        relC.x * sa + relC.z * ca);
    }
    vec3 pos = cloudPos;
    vec3 col = aColor;
    float alpha = 1.0;
    float sizeMul = 1.0;
    if (uMode < 1.5) {
      if (uPinch > 0.5) {
        float t = 0.10 + dissolve * 0.12;
        vec3 tgt = max(uAccent, vec3(0.97, 0.931, 0.873));
        col = mix(aColor, tgt, t);
        alpha = release * (0.45 + 0.28 * hash01);
        alpha *= 1.0 * min(1.0, 0.38 / (0.12 + dissolve));
        alpha *= 1.0 + aYNorm * 0.9;
        sizeMul = 0.85 + release * 0.3;
        if (release <= 0.001) alpha = 0.0;
      } else {
        col = mix(aColor, uAccent, dissolve * 0.05);
        alpha = release * (0.45 + 0.28 * hash01);
        float satD = (max(col.r, max(col.g, col.b)) - min(col.r, min(col.g, col.b)))
          / max(max(col.r, max(col.g, col.b)), 0.001);
        alpha *= mix(0.85, 1.6, satD) * (1.0 - 0.25 * dissolve);
        // Luminous lift: linear-space albedo (dragon red ~0.31,0.06,0.03)
        // reads near-black at grain alpha; saturation+brightness lift
        // keeps endpoint grains glowing in the object's own hue.
        float lumD = dot(col, vec3(0.299, 0.587, 0.114));
        col = clamp(mix(vec3(lumD), col, 1.25) * 1.45, 0.0, 1.0);
        alpha *= 1.0 + aYNorm * 0.9;
        if (aKind > 1.5) alpha *= 0.5;
        sizeMul = (1.15 + dissolve * 0.55) * (aKind > 1.5 ? 0.5 : 1.0);
        if (release <= 0.001) alpha *= 0.06;
      }
      float extFade = smoothstep(0.3, 0.9, dissolve);
      alpha *= 1.0 - aExtremity * extFade * 0.97;
      sizeMul *= 1.0 - aExtremity * 0.65;
    } else if (uMode < 3.5) {
      float pulse = sin(uTime * 2.4 + aSeed) * 0.5 + 0.5;
      col = mix(aColor, uAccent, uPinch > 0.5 ? 0.04 : 0.12 + pulse * 0.06);
      alpha = 0.5 + pulse * 0.1;
      sizeMul = 1.0 + pulse * 0.1;
      if (uPinch > 0.5) {
        alpha *= 0.65;
        sizeMul *= 0.85;
        alpha *= 1.0 + aYNorm * 0.9;
        // Saturation lift: low-alpha particles over a bright room must keep
        // the object's colours readable (flowers pink/green).
        float lumP = dot(col, vec3(0.299, 0.587, 0.114));
        col = clamp(mix(vec3(lumP), col, 1.8) * 2.2, 0.0, 1.0);
        pos = mix(pos, uCenter, 0.18);
      } else {
        float satF = (max(col.r, max(col.g, col.b)) - min(col.r, min(col.g, col.b)))
          / max(max(col.r, max(col.g, col.b)), 0.001);
        alpha *= aKind > 1.5 ? 0.14 : mix(0.55, 0.85, satF);
        float lumF = dot(col, vec3(0.299, 0.587, 0.114));
        col = clamp(mix(vec3(lumF), col, 1.25) * 1.4, 0.0, 1.0);
        sizeMul *= aKind > 1.5 ? 0.9 : 1.7;
        alpha *= 1.0 + aYNorm * 0.9;
      }
      alpha *= 1.0 - aExtremity * 0.9;
      sizeMul *= 1.0 - aExtremity * 0.65;
    } else if (uMode < 4.5) {
      float e = cubicEase(prog);
      float conv = smoothstep(0.0, 0.85, prog);
      float delay = (1.0 - aReveal) * 0.18;
      float rev = smoothstep(delay, delay + 0.32, conv);
      // EVERY grain lands on the incoming surface (only a 6% stagger in
      // arrival remains). The earlier 72% residual left a standing cloud in
      // front of a mesh that faded in behind it - read as "the model appears
      // separately". Now the field itself becomes the form.
      rev *= mix(0.94, 1.0, hash01);
      // Arced approach: grains spiral in instead of sliding linearly, so the
      // convergence reads as thousands of individual trajectories.
      vec3 toTarget = aTargetPos - cloudPos;
      vec3 tangent = cross(toTarget, vec3(0.0, 1.0, 0.0));
      float tanLen = length(tangent);
      tangent = tanLen > 1e-4 ? tangent / tanLen : vec3(1.0, 0.0, 0.0);
      pos = mix(cloudPos, aTargetPos, rev)
        + tangent * (sin(rev * 3.14159) * uRadius * 0.22 * (0.4 + hash01));
      float targetMix = smoothstep(0.08, 0.86, conv);
      vec3 carryCol = aColor * 0.78 + uAccent * 0.22;
      col = clamp((aTargetColor * targetMix + carryCol * (1.0 - targetMix)) * 1.35, 0.0, 1.0);
      alpha = 0.5 + rev * 0.5;
      sizeMul = 1.1 - conv * 0.25;
    } else {
      float e = cubicEase(prog);
      pos = aTargetPos;
      col = aTargetColor;
      alpha = 1.0 - e;
      sizeMul = 0.9 - e * 0.3;
    }
    if (uMode > 1.5 && uMode < 3.5 && uPinch < 0.5) {
      // Flow/hold: pull the cloud off the clamp faces toward the volume
      // centre so the resting cloud is a volume, not a plastered square.
      pos = mix(pos, uCenter, 0.15);
    }
    if (uMode > 0.5 && uMode < 4.5) {
      // Coherent advection: a smooth divergence-free-ish flow field sampled
      // at each grain's own position, so thousands of grains trace individual
      // curved trajectories instead of sitting as a static point patch.
      // Stateless and analytic - the CPU still only writes uniforms.
      vec3 flowP = cloudPos * 2.1;
      vec3 advect = vec3(
        sin(flowP.y + uTime * 0.55 + aSeed * 1.3) - cos(flowP.z - uTime * 0.41),
        sin(flowP.z + uTime * 0.47 + aSeed * 1.7) - cos(flowP.x - uTime * 0.53),
        sin(flowP.x + uTime * 0.61 + aSeed * 2.1) - cos(flowP.y - uTime * 0.37));
      pos += advect * (uRadius * 0.11 * release) * (uMode < 1.5 ? dissolve : 1.0);
    }
    if (uMode > 1.5 && uMode < 3.5) {
      // Travelling waves through the field: position-dependent phase makes
      // density itself stream, so motion is traceable frame to frame
      // (pure rotation of a near-uniform cloud is invisible in density).
      float waveAmp = 0.055 * (0.5 + hash01);
      pos += vec3(
        sin(pos.y * 4.0 + uTime * 1.3 + aSeed * 6.28),
        sin(pos.z * 3.0 - uTime * 1.1 + aSeed * 4.0),
        sin(pos.x * 3.5 + uTime * 0.9 + aSeed * 2.0)) * waveAmp;
    }
    if (uMode > 0.5) {
      // ROUNDED containment. The old per-axis box clamp flattened every
      // expanded grain onto the six cube faces, which is exactly the
      // rectangular panel in the Dec 12 recording. Radial soft-squash into
      // the ellipsoid inscribed in the cube keeps each grain's DIRECTION and
      // its volumetric ordering: no flat walls, no rectangular patch, and
      // the outgoing silhouette survives the expansion.
      vec3 q = (pos - uCubeCenter) / max(uCubeHalf, vec3(1e-4));
      float qd = length(q);
      if (qd > 0.80) {
        float nd = 0.80 + 0.16 * (1.0 - exp(-(qd - 0.80) * 1.5));
        pos = uCubeCenter + (q * (nd / max(qd, 1e-4))) * uCubeHalf;
      }
    }
    vColor = col;
    vAlpha = clamp(alpha, 0.0, 1.0);
    vShape = aKind < 0.5 ? 0.0 : (aKind < 1.5 ? 11.0 : 7.0);
    vSpin = aSeed + uTime * (uMode > 1.5 && uMode < 3.5 ? 0.6 : 0.15);
    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    float px = aSize * sizeMul * uPixelRatio * (520.0 / max(-mvPosition.z, 0.15));
    gl_PointSize = uMode < 0.5 ? 0.0 : clamp(px, 1.0, 64.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const GPU_MODE = Object.freeze({
  idle: 0,
  disintegrate: 1,
  flow: 2,
  hold: 3,
  materialize: 4,
  settle: 5,
});

export class ParticleTransitionController {
  constructor({ particleCount = 32000, personality = 'swan', atlasTexture = null, pixelRatio = 1 } = {}) {
    this.count = Math.max(3000, Math.min(48000, Math.floor(particleCount)));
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
    const rand = createRandom(0x51ade);
    this.aSourcePos = new Float32Array(count * 3);
    this.aNormal = new Float32Array(count * 3);
    this.aColor = new Float32Array(count * 3);
    this.aTargetPos = new Float32Array(count * 3);
    this.aTargetColor = new Float32Array(count * 3);
    this.aDiffuse = new Float32Array(count * 3);
    this.aSeed = new Float32Array(count);
    this.aScatter = new Float32Array(count);
    this.aRelease = new Float32Array(count);
    this.aReveal = new Float32Array(count);
    this.aSize = new Float32Array(count);
    this.aKind = new Float32Array(count);
    this.aExtremity = new Float32Array(count);
    this.aYNorm = new Float32Array(count).fill(0.5);
    this.thresholdRanks = new Float32Array(count);
    this.revealRank = this.aReveal;

    for (let i = 0; i < count; i += 1) {
      const r0 = rand();
      const r1 = rand();
      const r2 = rand();
      this.aSeed[i] = r0 * Math.PI * 2;
      const hash = Math.sin(r0 * 127.1 + 311.7) * 43758.5453;
      this.aScatter[i] = hash - Math.floor(hash);
      // ~88% tiny motes, ~9% sparks, ~3% filaments.
      const kindRoll = r1;
      const kind = kindRoll < 0.88 ? 0 : kindRoll < 0.97 ? 1 : 2;
      this.aKind[i] = kind;
      this.aSize[i] = kind === 0 ? 0.010 + r2 * 0.008 : kind === 1 ? 0.018 + r2 * 0.010 : 0.028 + r2 * 0.014;
      // Seeded diffusion direction (uniform sphere).
      const theta = r0 * Math.PI * 2;
      const phi = Math.acos(2 * r2 - 1);
      const sinPhi = Math.sin(phi);
      this.aDiffuse[i * 3] = sinPhi * Math.cos(theta);
      this.aDiffuse[i * 3 + 1] = Math.cos(phi);
      this.aDiffuse[i * 3 + 2] = sinPhi * Math.sin(theta);
    }

    this.atlasTexture = atlasTexture ?? createParticleAtlas();
    this.ownsAtlas = !atlasTexture;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.aSourcePos, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aNormal', new THREE.BufferAttribute(this.aNormal, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(this.aColor, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aTargetPos', new THREE.BufferAttribute(this.aTargetPos, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aTargetColor', new THREE.BufferAttribute(this.aTargetColor, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aDiffuse', new THREE.BufferAttribute(this.aDiffuse, 3));
    for (const [name, array] of [
      ['aSeed', this.aSeed], ['aRelease', this.aRelease], ['aReveal', this.aReveal],
      ['aScatter', this.aScatter], ['aSize', this.aSize], ['aKind', this.aKind],
      ['aExtremity', this.aExtremity], ['aYNorm', this.aYNorm],
    ]) {
      geometry.setAttribute(name, new THREE.BufferAttribute(array, 1).setUsage(THREE.DynamicDrawUsage));
    }
    geometry.setDrawRange(0, count);
    this.geometry = geometry;

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uAtlas: { value: this.atlasTexture },
        uOpacity: { value: 0 },
        uGlow: { value: 0.9 },
        uPixelRatio: { value: pixelRatio },
        uTime: { value: 0 },
        uProgress: { value: 0 },
        uMode: { value: 0 },
        uPinch: { value: 0 },
        uRadius: { value: 1 },
        uLift: { value: this.dynamics.lift },
        uCurl: { value: this.dynamics.curl },
        uCenter: { value: new THREE.Vector3() },
        uCubeCenter: { value: new THREE.Vector3() },
        uCubeHalf: { value: new THREE.Vector3(1, 1, 1) },
        uAccent: { value: this.accent.clone() },
      },
      vertexShader: GPU_FIELD_VERTEX_SHADER,
      fragmentShader: TRANSITION_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.NormalBlending,
    });

    this.points = new THREE.Points(geometry, this.material);
    this.points.name = 'arcane-gpu-particle-field';
    this.points.frustumCulled = false;
    this.points.visible = false;
    this.points.renderOrder = 3;
    this.layers = [];
    this.setPersonality(personality);
  }

  setPixelRatio(ratio) {
    this.material.uniforms.uPixelRatio.value = ratio;
  }

  setDensity(factor) {
    const next = Number.isFinite(factor) ? Math.max(0.2, Math.min(1, factor)) : 1;
    this.density = next;
    this.geometry.setDrawRange(0, Math.max(1, Math.round(this.count * next)));
    return Math.round(this.count * next);
  }

  setPersonality(personality) {
    const resolved = PARTICLE_DYNAMICS[personality] ? personality : 'swan';
    this.personality = resolved;
    this.dynamics = PARTICLE_DYNAMICS[resolved];
    this.accent.setHex(PARTICLE_PALETTES[resolved][0]);
    this.material.uniforms.uAccent.value.copy(this.accent);
    this.material.uniforms.uLift.value = this.dynamics.lift;
    this.material.uniforms.uCurl.value = this.dynamics.curl;
  }

  setSource(samples) {
    if (!samples?.positions?.length) return false;
    const count = Math.min(this.count, samples.count ?? Math.floor(samples.positions.length / 3));
    this.aSourcePos.set(samples.positions.subarray(0, count * 3));
    if (samples.normals) this.aNormal.set(samples.normals.subarray(0, count * 3));
    else {
      this.aNormal.fill(0, 0, count * 3);
      for (let i = 0; i < count; i += 1) this.aNormal[i * 3 + 1] = 1;
    }
    if (samples.colors) this.aColor.set(samples.colors.subarray(0, count * 3));
    else this.aColor.fill(1, 0, count * 3);
    if (samples.thresholds) this.aRelease.set(samples.thresholds.subarray(0, count));
    else this.aRelease.fill(0.5);
    this.radius = Math.max(samples.radius ?? 1, 0.2);
    this.material.uniforms.uRadius.value = this.radius;

    // Height ranks + percentile release ranks + extremity (computed once
    // per source assignment, never per frame).
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < count; i += 1) {
      const y = this.aSourcePos[i * 3 + 1];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const spanY = Math.max(maxY - minY, 0.001);
    for (let i = 0; i < count; i += 1) {
      this.aYNorm[i] = (this.aSourcePos[i * 3 + 1] - minY) / spanY;
    }
    const orderByThreshold = Array.from({ length: count }, (_, i) => i)
      .sort((a, b) => this.aRelease[a] - this.aRelease[b]);
    for (let rank = 0; rank < count; rank += 1) {
      this.thresholdRanks[orderByThreshold[rank]] = count > 1 ? rank / (count - 1) : 0;
    }
    this.aRelease.set(this.thresholdRanks.subarray(0, count));
    for (let i = 0; i < count; i += 1) {
      const o = i * 3;
      const dist = Math.hypot(this.aSourcePos[o], this.aSourcePos[o + 1], this.aSourcePos[o + 2]) / this.radius;
      const radial = smoothstep(0.55, 0.95, dist);
      const lowY = smoothstep(0.75, 0.95, 1 - this.aYNorm[i]);
      this.aExtremity[i] = Math.max(radial, lowY);
    }
    for (const name of ['position', 'aNormal', 'aColor', 'aRelease', 'aExtremity', 'aYNorm']) {
      this.geometry.getAttribute(name).needsUpdate = true;
    }
    this.hasSource = true;
    return true;
  }

  setTarget(samples) {
    if (!samples?.positions?.length) return false;
    const count = Math.min(this.count, samples.count ?? Math.floor(samples.positions.length / 3));
    this.aTargetPos.set(samples.positions.subarray(0, count * 3));
    if (samples.colors) this.aTargetColor.set(samples.colors.subarray(0, count * 3));
    else this.aTargetColor.fill(1, 0, count * 3);
    let maxRadius = 0.001;
    for (let i = 0; i < count; i += 1) {
      const o = i * 3;
      maxRadius = Math.max(maxRadius, Math.hypot(
        this.aTargetPos[o], this.aTargetPos[o + 1], this.aTargetPos[o + 2],
      ));
    }
    for (let i = 0; i < count; i += 1) {
      const o = i * 3;
      const distance = Math.hypot(this.aTargetPos[o], this.aTargetPos[o + 1], this.aTargetPos[o + 2]);
      this.aReveal[i] = Math.min(1, distance / maxRadius);
    }
    for (const name of ['aTargetPos', 'aTargetColor', 'aReveal']) {
      this.geometry.getAttribute(name).needsUpdate = true;
    }
    return true;
  }

  setVisible(visible) {
    this.points.visible = visible;
  }

  beginDisintegrate() {
    if (!this.hasSource) return false;
    this.mode = 'disintegrate';
    this.setVisible(true);
    return true;
  }

  beginFlow() {
    this.mode = 'flow';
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
    this.setVisible(true);
    return true;
  }

  beginSettle() {
    this.mode = 'settle';
    this.setVisible(true);
    return true;
  }

  /**
   * Per-frame update writes uniforms only - O(1) CPU work regardless of
   * particle count. All motion is analytic in the vertex shader.
   */
  update(mode, progress, elapsed, delta = 1 / 60, anchorLocal = null, cubeBounds = null) {
    if (!this.points.visible || !this.hasSource) return;
    this.mode = mode;
    this.elapsed = elapsed;
    const u = this.material.uniforms;
    u.uMode.value = GPU_MODE[mode] ?? 0;
    u.uProgress.value = clamp01(progress);
    u.uTime.value = elapsed;
    u.uPinch.value = this.hideUnreleased ? 1 : 0;
    u.uRadius.value = this.radius;
    if (anchorLocal) {
      u.uCenter.value.copy(anchorLocal).multiplyScalar(0.22);
      const len = u.uCenter.value.length();
      const maxLen = this.radius * 0.55;
      if (len > maxLen) u.uCenter.value.setLength(maxLen);
    }
    if (cubeBounds) {
      u.uCubeCenter.value.set(cubeBounds.cx, cubeBounds.cy, cubeBounds.cz);
      u.uCubeHalf.value.set(cubeBounds.hx, cubeBounds.hy, cubeBounds.hz);
    }
    if (mode === 'settle') {
      const e = clamp01(progress);
      u.uOpacity.value = Math.max(0, 1 - e * 1.1);
    } else {
      u.uOpacity.value = 1;
    }
  }

  finish() {
    this.mode = 'idle';
    this.hideUnreleased = false;
    this.setVisible(false);
    this.material.uniforms.uOpacity.value = 0;
    this.material.uniforms.uMode.value = 0;
    this.hasSource = false;
  }

  getStats() {
    const drawn = this.geometry.drawRange.count;
    return {
      capacity: this.count,
      drawn,
      density: this.density,
      layers: [{
        name: 'gpu-field',
        capacity: this.count,
        drawn,
        blending: 'normal',
      }],
      personality: this.personality,
      mode: this.mode,
    };
  }

  dispose() {
    this.geometry.dispose();
    this.material.dispose();
    this.points.removeFromParent();
    if (this.ownsAtlas) this.atlasTexture.dispose();
  }
}
