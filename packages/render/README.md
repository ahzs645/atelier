# Atelier render studio

Use the same three.js model, lighting, view and print maps for a movable preview, PNG stills and 360° exports. The engine owns the camera math, rendering, workers, denoiser and media encoding. The host owns the document, the model to display, controls and history.

| Entry | Use |
| --- | --- |
| `@atelier/render` | `createStillPreview`, local `renderStill`, scene preparation, camera and denoiser functions. Existing still-only clients can keep using this import. |
| `@atelier/render/studio` | The above plus `renderStudio`, `renderTurntable` and turntable validation. Import when the user opens the studio. |
| `@atelier/render/output` | Aspect ratios, `fitRenderSize` and presets without a renderer dependency. |
| `@atelier/render/finishes` | `createFinishMaps` for three.js materials and `bakeFinishPixels` for raw arrays. |
| `@atelier/render/vite` | Optional Vite 8 build plugin for sharing the worker's chunks with the main application. Only import this in a build config. |

## Set up a host

Use one copy of three.js. In an application linked to sibling sources, deduplicate `three` and allow Vite to serve the sibling workspace. Atelier resolves both denoiser models from local package assets, including on deployments under a base path.

```ts
import { defineConfig } from 'vite'
import { atelierStudio } from '@atelier/render/vite'

export default defineConfig({
  plugins: [atelierStudio()],
  build: { license: true },
  resolve: { dedupe: ['three'] },
})
```

The plugin includes the local model license and Mediabunny source link in `ATELIER-NOTICE.txt`. If you distribute these assets without the plugin, include [the notice](src/assets/NOTICE.txt) along with the dependency licenses.

The plugin emits an extra ES entry only when the app imports the studio worker. This lets worker and main thread request the same hashed renderer, denoiser and codec modules. Dynamic imports reachable from a worker skip Vite's DOM preload links. Without the plugin, configure Vite with `worker: { format: 'es' }` for the native module worker and its dynamic imports. Other bundlers need support for `new Worker(new URL(..., import.meta.url))` and local asset URLs.

## Compose once

Supply a scene of product meshes with decoded textures. Leave editor picking helpers, grid overlays, rig lights and presentation floors out of the source. Keep textures alive until jobs finish. The preview freezes geometry, so rebuild it after a model, pose or material edit. Resize or update the existing preview for camera and lighting changes.

```ts
import { createStillPreview, DEFAULT_STUDIO_VIEW, renderStudio,
  renderTurntable, studioPresets } from '@atelier/render/studio'

const size = { width: 1200, height: 900 }
const rig = {
  floorVisible: true, transparent: false, backgroundColor: '#ffffff',
  placement: { x: 0, y: 0, z: 0, height: 0 },
}
const preview = createStillPreview({ scene, camera }, canvas, {
  aspect: size.width / size.height,
  view: { ...DEFAULT_STUDIO_VIEW, azimuth: 20, elevation: 20, zoom: 95 },
  studioSettings: rig, exposure: 0.6,
})
const observer = new ResizeObserver(([entry]) => {
  const { width, height } = entry.contentRect
  if (width && height) preview.resize(width, height)
})
observer.observe(canvas)

// Run from the host's export action. Keep the controllers for its two buttons.
const cancel = new AbortController()
const finish = new AbortController()
const source = preview.createRenderSource()
const common = { ...size, studioSettings: rig, exposure: 0.6, signal: cancel.signal }
const png = await renderStudio(source, {
  ...common, ...studioPresets.standard, finishSignal: finish.signal,
  onBackend: (backend, reason) => console.info(backend, reason),
  onProgress: ({ stage, sample, samples }) => console.info(stage, sample, samples),
})
if (png.denoiseError) console.warn(png.denoiseError)
// Use png.blob for downloading and png.image for reading RGBA pixels.

// Example of a separate export action using the same camera.
const movie = await renderTurntable(source, {
  ...common, format: 'mp4', seconds: 4, fps: 24, direction: 'clockwise',
})

// Dispose after closing the studio and stopping pending jobs.
observer.disconnect()
preview.dispose()
```

- Size the canvas in CSS to the chosen output aspect. Pass the exact ratio to `preview.update({ aspect })` after changing dimensions. Use `onViewChange` to reflect orbit controls in the UI. `preview.view` is the current pose. The active camera instance changes when switching projection.
- Angles use degrees. The view orbits the product's bounding sphere, starting at +Z for azimuth zero. Zoom is a percentage of the fit along the short image edge. Pan is a world offset measured in model radii. Placement rotates about the model center, grounds the result and adds height as a percentage of model diameter. The camera follows the new center while preserving pan.
- Use the same exposure and rig for preview and export. `renderStudio` takes the composed camera from its source. For an automatically composed still without a preview use `renderStill(source, { ...size, studio: true })`.
- `cancel.abort()` discards a job. `finish.abort()` keeps the next complete path-traced sample and runs the remaining output stages. The result reports the actual sample count. A failed denoise returns the traced image and an error. Treat progress as relative to the current stage.
- Use `URL.createObjectURL(result.blob)` for a gallery. Revoke each URL on eviction or host disposal.

## Worker and output limits

Automatic mode starts a dedicated module worker, checks OffscreenCanvas WebGL 2 and copies visible static triangle meshes. It transfers privately owned geometry buffers, material parameters and one image per distinct texture source. Instancing, skins, morph targets, interleaved attributes and GPU-only maps require the local path or baking to ordinary static meshes. Choose `backend: 'worker'` to require a worker or `'local'` to stay on the main thread. Capability or startup failures can fall back automatically. Errors after rendering starts are reported to the caller.

WebGL 2 is required. Use HTTPS or localhost. Stills accept 16–4096 pixels per edge. Screenshot uses the raster rig. Test, Standard and High trace 40, 150 and 500 samples with three bounces and denoising. Custom settings support up to 4096 samples and 32 bounces. A transparent floor retains a raster shadow matte behind the traced product. Disabling the floor allows an exact solid color after tone mapping. The floor is suspended under the model to keep bottom views visible.

Turntables use the raster rig, one WebGL context and one full rotation. They allow 1–12 seconds, 1–30 fps and at most 1920 pixels per edge. H.264 MP4 requires an available WebCodecs encoder and even dimensions. MP4 uses an opaque color matte. GIF has binary alpha. A ZIP of PNGs preserves full alpha. GIF and ZIP are limited to 120 million pixels across the full animation. Keep device memory in mind for large jobs.

## Printed materials

```ts
import { createFinishMaps } from '@atelier/render/finishes'

const maps = await createFinishMaps(artTexture, [
  { type: 'foil', area: 'dark', tint: '#eac45c', strength: 0.9 },
  { type: 'spot-uv', area: 'mask', mask: decodedMask, strength: 1 },
])
const material = new THREE.MeshPhysicalMaterial({ ...maps.material, transparent: true })
// When the surface is replaced
material.dispose()
maps.dispose()
```

Coverage can follow printed alpha, light or dark ink, or a separate grayscale mask. The layers share packed clearcoat, roughness and metalness channels. Emboss and deboss use normal maps, soft touch uses roughness and sheen, and foil can tint the color map. These are visual surface effects. They leave the cut geometry and physical thickness unchanged. The default bake limit is 2048 pixels along the longest edge. Disposal releases generated maps and leaves the input texture with the caller.
