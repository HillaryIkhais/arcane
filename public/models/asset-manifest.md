# 3D Asset Manifest

This manifest records provenance and licensing for every 3D asset referenced by the application. Model files are local development assets and are not intended for redistribution.

## `swan.glb`

- **Original model:** 3D Swan Bird (Mute swan, CGI)
- **Creator:** Innerscene
- **Source page:** https://www.innerscene.com/tools/library/3d-parts/swan-e38bf639
- **Direct source:** https://www.innerscene.com/api/library/swan-e38bf639/download
- **Original format:** GLB (glTF 2.0 binary)
- **Converted format:** Re-exported from Blender 5.3: transforms applied, geometry centred on the world origin, PBR materials and embedded textures preserved. No geometry decimation.
- **License:** CC0 1.0 Universal / public domain dedication
- **Attribution:** Not required; credit is welcome.
- **Embedded asset notice:** `Authored by Innerscene Corp (innerscene.com). Public domain: dedicated under CC0 1.0 Universal.`
- **Observed contents:** approximately 46,942 vertices, 156,264 indices (about 78,132 triangles), 133 meshes, 14 materials, 12 embedded images.
- **Animation clips:** None — the model has no skeleton. The implementation uses procedural floating, a gentle body nod/roll (approximating the brief's neck movement), and additive flutter on the separately modelled wing/covert nodes.
- **Optimization/conversion:** Re-centred pivot in Blender so rotation spins about the object's geometric centre. Original 19,304,136-byte GLB structure preserved.
- **SHA-256:** `7f04cb1228b85e6bdd13f65399069a4357fe72d587d91a8fd9eea6cf6a274674`

### Single-image reconstruction attempt (TripoSR)

A photorealistic swan was also reconstructed from the single reference image at `public/models/🌸🦢.jpg` using the free, CPU-hosted TripoSR Space (`Ahmedbelaid1/triposr`, MIT-licensed model, no paid service). The output mesh (86k verts / 109k tris) had a usable silhouette but a scrambled baked texture atlas and crumpled geometry from the water background, so it did not meet the visual-quality bar and was **not** shipped. The CC0 Innerscene swan above is used instead.

Reconstruction artifacts retained for reference:
- `assets/work/swan_source_image.jpg` — preserved single reference image (736×677).
- `assets/work/swan_cutout.png` — local rembg cutout prepared for reconstruction.
- `assets/work/swan_reconstructed_v2.glb` — TripoSR OBJ→GLB conversion (not shipped).
- `assets/work/swan_extract2/` — raw Space output (mesh.obj + texture.png).
- `assets/work/swan_views2/` — TripoSR inspection renders (not shipped).

## `rose.glb`

- **Original model:** Rose Flower with Stem
- **Creator:** Innerscene
- **Source page:** https://www.innerscene.com/tools/library/3d-parts/rose-flower-with-stem-b2a45a50
- **Direct source:** https://www.innerscene.com/api/library/rose-flower-with-stem-b2a45a50/download
- **Original format:** GLB (glTF 2.0 binary)
- **Converted format:** None
- **License:** CC0 1.0 Universal / public domain dedication
- **Attribution:** Not required; credit is welcome.
- **Embedded asset notice:** `Authored by Innerscene Corp (innerscene.com). Public domain: dedicated under CC0 1.0 Universal.`
- **Observed contents:** approximately 11,372 vertices, 32,796 indices (about 10,932 triangles), 43 meshes, 3 materials, 3 embedded images.
- **Animation clips:** None. The application adds bouquet-level procedural motion.
- **Optimization/conversion:** None. The original 903,056-byte GLB is retained.
- **SHA-256:** `85e73de05d97ce1af2d923e945fcafb90e928832d503a99e02d71b44072a0286`

## `daisy.glb`

- **Original model:** Daisy Flower with Stem
- **Creator:** Innerscene
- **Source page:** https://www.innerscene.com/tools/library/3d-parts/daisy-flower-with-stem-ad0fc829
- **Direct source:** https://www.innerscene.com/api/library/daisy-flower-with-stem-ad0fc829/download
- **Original format:** GLB (glTF 2.0 binary)
- **Converted format:** None
- **License:** CC0 1.0 Universal / public domain dedication
- **Attribution:** Not required; credit is welcome.
- **Embedded asset notice:** `Authored by Innerscene Corp (innerscene.com). Public domain: dedicated under CC0 1.0 Universal.`
- **Observed contents:** approximately 7,016 vertices, 18,648 indices (about 6,216 triangles), 64 meshes, 4 materials, 4 embedded images.
- **Animation clips:** None. The application adds bouquet-level procedural motion.
- **Optimization/conversion:** None. The original 4,561,272-byte GLB is retained.
- **SHA-256:** `5b0bfdd2d97d93ae22ba774cb6cb339eab70bd331b67802a10961f2d0c9bc8b3`

The Flowers object now uses the dedicated `flower_bouquet.glb` below. The `rose.glb` and `daisy.glb` files are retained as verified CC0 alternates and are not loaded by the current configuration.

## `flower_bouquet.glb`

- **Original model:** Rose bouquet with wrapping ribbon and foliage
- **Creator:** Innerscene
- **Source:** provided in the project's original asset set as `flower_bouquet.glb`
- **Original format:** GLB (glTF 2.0 binary)
- **Converted format:** None — verified as-is
- **License:** CC0 1.0 Universal / public domain dedication (per the supplied asset set)
- **Attribution:** Not required; credit is welcome.
- **Verified contents:** 285,739 vertices / 285,860 triangles, 63 meshes, 20 materials, 20 embedded images.
- **Animation clips:** None. The application adds independent per-stem procedural sway (each flower node carries its own cached seed and speed) plus a 16-second 360° spin about the bouquet's centred pivot.
- **File size:** 40,353,160 bytes
- **SHA-256:** `e908382580f357331096f7e188c8b9c787f7f7f827aadb53c36a19e9ec7ea729`
- **Why this asset:** it reads immediately as a lush bouquet — layered pink and white roses, green foliage, wrapped stems and ribbon — and matches the required pink/white/green particle palette far better than the sparse rose/daisy stems.
- **Performance note:** at 286k triangles and 40 MB it is the heaviest asset in the set; it loads asynchronously and does not block the other objects.

## `dragon.glb`

- **Shipped file:** a single-mesh, textured dragon model provided in the project's original asset set.
- **Original format:** GLB (glTF 2.0 binary)
- **Converted format:** None — verified as-is
- **License:** retained from the supplied asset set. Provenance for the current file is **not independently verified**: an earlier revision of this manifest described the Quaternius "Dragon Evolved" download (poly.pizza), but the shipped bytes no longer match that file, so the Quaternius credit and CC0 claim must not be relied on until re-confirmed.
- **Verified contents (parsed from the shipped GLB):** 439,785 vertices, 2,400,000 indices (800,000 triangles), one mesh (`dragon`), one node, one material, three embedded textures; vertex attributes are POSITION, NORMAL, TEXCOORD_0.
- **Animation clips:** None — **0 clips and 0 skins**. The model is one rigid mesh with no skeleton and no wing/tail sub-geometry.
- **Runtime animation (procedural, per the no-fake-rig rule):** continuous 360° spin every 10 seconds about the centred pivot, gentle floating, plus body-level flight dynamics in `src/animationController.js` — a rhythmic pitch surge and banking roll locked to a 1.6 Hz flap beat and a lift bob on the downbeat. True wing-flap/tail-joint motion is **not possible** with this asset and is not claimed.
- **File size:** 30,633,720 bytes
- **SHA-256:** `914f9019a3af1b695ba523637430c7708711549cbb2d66e27728ca0dca2aeb7b`
- **Performance note:** at 800k triangles and 30.6 MB it is the heaviest asset in the set; it loads asynchronously and does not block the other objects.

## `snoopy.glb`

- **Original model:** Snoopy
- **Creator:** Daz / Darren.Hogan
- **Source page:** https://sketchfab.com/3d-models/snoopy-df94fc680c404ffeb0a7b864958600a5
- **Original format:** GLB (glTF 2.0 binary)
- **Converted format:** None — verified as-is
- **Model license:** Creative Commons Attribution-NonCommercial 4.0 (CC BY-NC 4.0)
- **Attribution requirement:** “Snoopy” by Daz / Darren.Hogan, from the linked Sketchfab model page, licensed under CC BY-NC 4.0.
- **Commercial use:** Not allowed by the model license.
- **Character-rights notice:** The model license does not independently clear the underlying Peanuts/Snoopy character rights. This file is approved only for a private, non-commercial prototype unless separate rights are obtained.
- **Verified contents:** 20,186 vertices / 31,520 triangles, 2 materials, 96-joint skin, one animation clip named `Walk`.
- **File size:** 9,282,680 bytes
- **SHA-256:** `9b978a153fe24a0a7df1fb67e3a9f2213852f4bf17b4b20b8f37abadedc364c1`
- **Runtime animation:** the `Walk` clip plays continuously, with an additional procedural bounce and body tilt in `src/animationController.js`, plus an additive offset on the model's real head bone (`DEF-head_07`). The asset has no ear bones, so ear motion is intentionally omitted rather than faked. The character also spins 360° every 10 seconds about its own centred pivot.
- **Verified in-browser:** textures load, the skeleton binds, the clip is discovered, and the mesh renders. No generic dog or unlicensed replacement is used.

## Hand-tracking model

- **File:** `public/mediapipe/hand_landmarker.task`
- **Component:** Google MediaPipe Hand Landmarker, float16 model
- **Source:** https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
- **Code license:** Apache License 2.0 (MediaPipe Tasks Vision)
- **SHA-256:** `fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1`
- **Runtime files:** The MediaPipe WASM runtime is copied from the installed `@mediapipe/tasks-vision` package into `public/mediapipe/wasm/`.
