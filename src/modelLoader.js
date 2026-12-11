import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export class ModelLoadError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'ModelLoadError';
  }
}

export class ModelLoader {
  constructor() {
    this.loader = new GLTFLoader();
  }

  async load(url) {
    try {
      return await this.loader.loadAsync(url);
    } catch (error) {
      throw new ModelLoadError(`Could not load ${url}`, error);
    }
  }

  async loadSingle(url, targetSize, onProgress) {
    const gltf = await this.load(url);
    onProgress?.(1);
    const root = prepareModel(gltf.scene, targetSize);
    return {
      root,
      animations: gltf.animations ?? [],
      source: gltf.scene,
    };
  }

  async loadBouquet(roseUrl, daisyUrl, targetSize, onProgress) {
    const [roseGltf, daisyGltf] = await Promise.all([this.load(roseUrl), this.load(daisyUrl)]);
    onProgress?.(1);

    const rose = prepareModel(roseGltf.scene, targetSize * 0.66, false);
    const daisy = prepareModel(daisyGltf.scene, targetSize * 0.56, false);
    const bouquet = new THREE.Group();
    bouquet.name = 'rose-daisy-bouquet';

    const roseA = rose;
    roseA.position.set(-0.16, -0.02, 0.03);
    roseA.rotation.set(0.96, -0.24, -0.16);
    bouquet.add(roseA);

    const daisyA = daisy;
    daisyA.position.set(0.24, -0.16, 0.08);
    daisyA.rotation.set(1.06, 0.34, 0.2);
    bouquet.add(daisyA);

    const roseB = rose.clone(true);
    roseB.position.set(0.05, -0.24, -0.05);
    roseB.rotation.set(0.88, 0.16, 0.27);
    roseB.scale.setScalar(0.72);
    bouquet.add(roseB);

    const daisyB = daisy.clone(true);
    daisyB.position.set(-0.27, -0.25, -0.03);
    daisyB.rotation.set(1.12, -0.38, -0.22);
    daisyB.scale.setScalar(0.68);
    bouquet.add(daisyB);

    const materials = makeFadeable(bouquet);
    bouquet.userData.materials = materials;
    return {
      root: bouquet,
      animations: [],
      materials,
      source: bouquet,
    };
  }
}

export function prepareModel(source, targetSize, fadeable = true) {
  source.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(source);
  const size = bounds.getSize(new THREE.Vector3());
  const center = bounds.getCenter(new THREE.Vector3());
  const largestDimension = Math.max(size.x, size.y, size.z, 0.001);
  const scale = targetSize / largestDimension;

  const pivot = new THREE.Group();
  pivot.name = source.name || 'model-pivot';
  const content = new THREE.Group();
  content.name = `${pivot.name}-content`;
  content.add(source);
  content.scale.setScalar(scale);
  content.position.copy(center).multiplyScalar(-scale);
  pivot.add(content);

  pivot.userData.content = content;
  pivot.userData.originalBounds = {
    min: bounds.min.clone(),
    max: bounds.max.clone(),
    size: size.clone(),
    center: center.clone(),
  };

  // Enable shadows on all meshes for realistic CGI presentation.
  pivot.traverse((object) => {
    if (object.isMesh) {
      object.castShadow = true;
      object.receiveShadow = true;
    }
  });

  if (fadeable) pivot.userData.materials = makeFadeable(pivot);
  return pivot;
}

/**
 * Re-centre a loaded form so its HAND CONTACT point — not its middle — sits
 * at the pivot origin.
 *
 * `anchorNorm` is bbox-normalized per axis: {x:0.5, y:0.2} is the point a
 * fifth of the way up the middle of the box. Putting the swan's lower body,
 * Snoopy's feet or the bouquet's stem base at the origin is what lets the
 * thumb tip act as a real contact anchor later: the model hangs off that
 * point instead of floating around its centroid. A pure shift, so geometry,
 * animations and precomputed particle samples all move together.
 */
export function applyAnchor(root, anchorNorm = null) {
  if (!root || !anchorNorm) return root;
  root.updateMatrixWorld(true);

  const bounds = new THREE.Box3().setFromObject(root);
  if (!Number.isFinite(bounds.min.x) || !Number.isFinite(bounds.max.x)) return root;

  const size = bounds.getSize(new THREE.Vector3());
  const point = new THREE.Vector3(
    bounds.min.x + size.x * (anchorNorm.x ?? 0.5),
    bounds.min.y + size.y * (anchorNorm.y ?? 0.5),
    bounds.min.z + size.z * (anchorNorm.z ?? 0.5),
  );

  root.position.sub(point);
  root.updateMatrixWorld(true);
  root.userData.contactOffset = point;
  return root;
}

const DISSOLVE_GLSL_NOISE = `
  float arcaneHash31(vec3 p) {
    return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453);
  }
  float arcaneNoise3(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);
    float n000 = arcaneHash31(i);
    float n100 = arcaneHash31(i + vec3(1.0, 0.0, 0.0));
    float n010 = arcaneHash31(i + vec3(0.0, 1.0, 0.0));
    float n110 = arcaneHash31(i + vec3(1.0, 1.0, 0.0));
    float n001 = arcaneHash31(i + vec3(0.0, 0.0, 1.0));
    float n101 = arcaneHash31(i + vec3(1.0, 0.0, 1.0));
    float n011 = arcaneHash31(i + vec3(0.0, 1.0, 1.0));
    float n111 = arcaneHash31(i + vec3(1.0, 1.0, 1.0));
    return mix(
      mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y),
      mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y),
      u.z
    );
  }
`;

function createDissolveUniforms() {
  return {
    uDissolveAmount: { value: -0.2 },
    uDissolveEdge: { value: 0.045 },
    uDissolveShimmer: { value: 0 },
    uDissolveTime: { value: 0 },
    uDissolveSeed: { value: 13 },
    uDissolveScale: { value: 3.1 },
    uDissolveColor: { value: new THREE.Color(0xffffff) },
    uDissolveReferenceInverse: { value: new THREE.Matrix4() },
  };
}

function installDissolve(material, uniforms) {
  if (!material || !(
    material.isMeshStandardMaterial ||
    material.isMeshPhysicalMaterial ||
    material.isMeshPhongMaterial ||
    material.isMeshLambertMaterial
  )) return false;

  const previousCompile = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    if (previousCompile) previousCompile(shader, renderer);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        'void main() {',
        `uniform mat4 uDissolveReferenceInverse;
varying vec3 vDissolvePosition;
void main() {`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vDissolvePosition = (uDissolveReferenceInverse * modelMatrix * vec4(transformed, 1.0)).xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        'void main() {',
        `uniform float uDissolveAmount;
uniform float uDissolveEdge;
uniform float uDissolveShimmer;
uniform float uDissolveTime;
uniform float uDissolveSeed;
uniform float uDissolveScale;
uniform vec3 uDissolveColor;
varying vec3 vDissolvePosition;
${DISSOLVE_GLSL_NOISE}
void main() {`,
      )
      .replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
float arcaneNoiseValue = arcaneNoise3(vDissolvePosition * uDissolveScale + vec3(uDissolveSeed, uDissolveSeed * 1.7, -uDissolveSeed * 0.6));
float arcaneRadial = length(vDissolvePosition.xz);
float arcaneField = clamp(arcaneNoiseValue * 0.72 + (vDissolvePosition.y * 0.5 + 0.5) * 0.1 + arcaneRadial * 0.18, 0.0, 1.0);
if (arcaneField < uDissolveAmount) discard;`,
      )
      .replace(
        '#include <tonemapping_fragment>',
        `float arcaneEdge = 1.0 - smoothstep(0.0, uDissolveEdge, arcaneField - uDissolveAmount);
float arcaneShimmerWave = sin(vDissolvePosition.y * 18.0 - uDissolveTime * 5.0 + uDissolveSeed) * 0.5 + 0.5;
gl_FragColor.rgb += uDissolveColor * (arcaneEdge * 0.4 + uDissolveShimmer * arcaneShimmerWave * 0.1);
#include <tonemapping_fragment>`,
      );
  };
  material.customProgramCacheKey = () => 'arcane-material-dissolve-v1';
  material.needsUpdate = true;
  return true;
}

export function makeFadeable(root) {
  const materialMap = new Map();
  const materials = [];
  const uniforms = createDissolveUniforms();

  root.traverse((object) => {
    if (!object.isMesh || !object.material) return;
    const originals = Array.isArray(object.material) ? object.material : [object.material];
    const clones = originals.map((original) => {
      if (!materialMap.has(original.uuid)) {
        const clone = original.clone();
        // Keep the imported render pass opaque unless the asset itself is
        // transparent. Forcing transparent = true puts every mesh (the swan
        // has 133) into the back-to-front blended pass with no opaque depth
        // pass, which produces the ghostly overlap this scene must not show.
        // setModelOpacity flips this only while a fade is actually running.
        clone.userData.baseTransparent = original.transparent ?? false;
        clone.transparent = clone.userData.baseTransparent;
        clone.userData.baseOpacity = original.opacity ?? 1;
        clone.opacity = clone.userData.baseOpacity;
        installDissolve(clone, uniforms);
        materialMap.set(original.uuid, clone);
        materials.push(clone);
      }
      return materialMap.get(original.uuid);
    });
    object.material = Array.isArray(object.material) ? clones : clones[0];
  });

  root.userData.dissolveUniforms = uniforms;
  return materials;
}

export function setModelOpacity(root, opacity) {
  const materials = root.userData.materials ?? [];
  for (const material of materials) {
    material.opacity = (material.userData.baseOpacity ?? 1) * opacity;
    // Blend only while the form is actually fading. The mesh dissolve itself
    // is a shader discard, so it needs no transparent pass at opacity 1.
    const needsBlend = material.userData.baseTransparent || material.opacity < 0.999;
    if (material.transparent !== needsBlend) material.transparent = needsBlend;
    // A fading ghost mesh must not write depth: it would occlude the
    // converging particle field behind it and render as a black
    // silhouette (caught at materialize 60%: snoopy read near-black
    // while its grains were hidden behind the mesh's own depth).
    material.depthWrite = !needsBlend;
  }
}

/**
 * Drives the material-preserving erosion front. `referenceRoot` defines the
 * coordinate space shared with the precomputed surface particles.
 */
export function setModelDissolve(root, {
  amount = -0.2,
  edge = 0.045,
  shimmer = 0,
  time = 0,
  color = 0xffffff,
  seed = 13,
  referenceRoot = null,
} = {}) {
  const uniforms = root?.userData?.dissolveUniforms;
  if (!uniforms) return false;
  uniforms.uDissolveAmount.value = amount;
  uniforms.uDissolveEdge.value = edge;
  uniforms.uDissolveShimmer.value = shimmer;
  uniforms.uDissolveTime.value = time;
  uniforms.uDissolveSeed.value = seed;
  if (typeof color === 'number') uniforms.uDissolveColor.value.setHex(color);
  else if (color?.isColor) uniforms.uDissolveColor.value.copy(color);
  if (referenceRoot) {
    referenceRoot.updateMatrixWorld(true);
    uniforms.uDissolveReferenceInverse.value.copy(referenceRoot.matrixWorld).invert();
  }
  return true;
}

export function disposeObject(root) {
  root.traverse((object) => {
    if (!object.isMesh) return;
    object.geometry?.dispose();
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (!material) continue;
      for (const value of Object.values(material)) {
        if (value?.isTexture) value.dispose();
      }
      material.dispose();
    }
  });
  root.removeFromParent();
}
