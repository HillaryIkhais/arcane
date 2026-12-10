import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/**
 * Renders a GLB as an eight-view inspection sheet (front, three-quarter
 * front, side, rear three-quarter, back, three-quarter rear, top, underside)
 * so reconstruction quality can be judged before the asset is approved.
 *
 * Query parameters:
 *   model   path to the GLB (default /models/swan.glb)
 *   title   label shown in the header
 *   cols    number of columns (default 4)
 *   bg      background colour (default studio grey)
 */
const params = new URLSearchParams(window.location.search);
const modelUrl = params.get('model') ?? '/models/swan.glb';
const title = params.get('title') ?? 'Model';
const columns = Number(params.get('cols') ?? 4);
const background = new THREE.Color(params.get('bg') ?? '#2b3037');

const VIEWS = [
  { label: 'Front', azimuth: 0, elevation: 0 },
  { label: 'Three-quarter front', azimuth: 45, elevation: 8 },
  { label: 'Side', azimuth: 90, elevation: 0 },
  { label: 'Three-quarter rear', azimuth: 135, elevation: 8 },
  { label: 'Back', azimuth: 180, elevation: 0 },
  { label: 'Three-quarter rear 2', azimuth: 225, elevation: 8 },
  { label: 'Top', azimuth: 0, elevation: 88 },
  { label: 'Underside', azimuth: 0, elevation: -88 },
];

const stage = document.querySelector('#stage');
const canvas = document.querySelector('#sheet');
const labelsRoot = document.querySelector('#labels');

document.querySelector('#title').textContent = title;
document.querySelector('#meta').textContent = modelUrl;

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.setClearColor(background, 1);

const scene = new THREE.Scene();
scene.background = background;

const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 200);

const hemisphere = new THREE.HemisphereLight(0xf2f7ff, 0x30363d, 2.1);
scene.add(hemisphere);

const key = new THREE.DirectionalLight(0xffffff, 2.6);
key.position.set(4, 6, 5);
scene.add(key);

const fill = new THREE.DirectionalLight(0xbcd7ff, 1.5);
fill.position.set(-5, 2, 3);
scene.add(fill);

const rim = new THREE.DirectionalLight(0xffd9b0, 1.9);
rim.position.set(0, 4, -6);
scene.add(rim);

const loader = new GLTFLoader();
const root = new THREE.Group();
scene.add(root);

let radius = 1;

function frameModel(object) {
  const bounds = new THREE.Box3().setFromObject(object);
  const size = bounds.getSize(new THREE.Vector3());
  const center = bounds.getCenter(new THREE.Vector3());
  radius = Math.max(size.length() * 0.5, 0.1);
  object.position.sub(center);
  return { size, center };
}

function positionCamera(view) {
  const distance = radius * 3.05;
  const azimuth = THREE.MathUtils.degToRad(view.azimuth);
  const elevation = THREE.MathUtils.degToRad(view.elevation);
  camera.position.set(
    Math.sin(azimuth) * Math.cos(elevation) * distance,
    Math.sin(elevation) * distance,
    Math.cos(azimuth) * Math.cos(elevation) * distance,
  );
  camera.lookAt(0, 0, 0);
}

function layout() {
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  const rows = Math.ceil(VIEWS.length / columns);
  const tileWidth = width / columns;
  const tileHeight = height / rows;

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height, false);

  camera.aspect = tileWidth / tileHeight;
  camera.updateProjectionMatrix();

  labelsRoot.innerHTML = '';
  VIEWS.forEach((view, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = view.label;
    label.style.left = `${(column + 0.5) * tileWidth}px`;
    label.style.top = `${row * tileHeight + 8}px`;
    labelsRoot.append(label);
  });

  return { tileWidth, tileHeight, rows };
}

function render() {
  const { tileWidth, tileHeight } = layout();
  renderer.setScissorTest(true);
  VIEWS.forEach((view, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = column * tileWidth;
    const y = heightFromBottom(row, tileHeight);
    renderer.setViewport(x, y, tileWidth, tileHeight);
    renderer.setScissor(x, y, tileWidth, tileHeight);
    positionCamera(view);
    renderer.render(scene, camera);
  });
  renderer.setScissorTest(false);
}

function heightFromBottom(row, tileHeight) {
  const rows = Math.ceil(VIEWS.length / columns);
  return (rows - 1 - row) * tileHeight;
}

window.addEventListener('resize', () => render());

loader
  .loadAsync(modelUrl)
  .then((gltf) => {
    root.add(gltf.scene);
    const { size } = frameModel(gltf.scene);

    let meshes = 0;
    let triangles = 0;
    let materials = new Set();
    let animations = gltf.animations?.length ?? 0;
    gltf.scene.traverse((object) => {
      if (!object.isMesh) return;
      meshes += 1;
      const geometry = object.geometry;
      const index = geometry.getIndex();
      triangles += (index ? index.count : geometry.getAttribute('position').count) / 3;
      const list = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of list) {
        if (material) materials.add(material.name || 'unnamed');
      }
    });

    document.querySelector('#meta').textContent =
      `${modelUrl} · ${meshes} mesh(es) · ${Math.round(triangles).toLocaleString()} tris · ` +
      `${materials.size} material(s) · ${animations} clip(s) · ` +
      `${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)}`;

    render();
    window.__INSPECT_READY__ = true;
  })
  .catch((error) => {
    document.querySelector('#meta').textContent = `Failed to load: ${error.message}`;
    window.__INSPECT_ERROR__ = error.message;
  });