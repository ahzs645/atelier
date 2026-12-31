import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  isTransformControlsPart,
  prepareSceneForPathTracing,
  prepareStudioScene,
  type StillRenderSource,
  type StillStudioSettings,
} from './still';

import {
  cameraView, DEFAULT_STUDIO_VIEW, studioDistance, viewTarget, type StudioCamera, type StudioView,
} from './studio-camera';

export interface StillPreviewUpdate {
  exposure?: number;
  studioSettings?: Partial<StillStudioSettings>;
  /** Exact output aspect, independent of display pixel rounding. */
  aspect?: number;
  view?: StudioView;
}

export interface StillPreviewOptions extends StillPreviewUpdate {
  width?: number;
  height?: number;
  onViewChange?: (view: StudioView) => void;
  /** Optional reduced pixel budget during pointer gestures. */
  interactionPixels?: number;
}

export interface StillPreview {
  readonly camera: StudioCamera;
  readonly view: StudioView;
  /** Frozen model geometry and the current preview camera for an exact still. */
  createRenderSource: () => StillRenderSource;
  resize: (width: number, height: number) => void;
  update: (options: StillPreviewUpdate) => void;
  render: () => void;
  dispose: () => void;
}

/**
 * Creates the fast, movable studio preview used to compose a path-traced still.
 * It deliberately prepares the same scene clone and studio rig as renderStill,
 * so the camera captured from this handle can be passed back as studioCamera.
 */
export function createStillPreview(
  source: StillRenderSource,
  canvas: HTMLCanvasElement,
  options: StillPreviewOptions = {},
): StillPreview {
  let width = Math.max(1, Math.round(options.width ?? canvas.clientWidth ?? 1));
  let height = Math.max(1, Math.round(options.height ?? canvas.clientHeight ?? 1));
  let disposed = false;
  // Keep a true model snapshot for the final render. Object3D.clone shares
  // BufferGeometry, while folding playback mutates position attributes in
  // place, so clone each mesh geometry as well as the scene hierarchy.
  const modelScene = source.scene.clone(true);
  const snapshotGeometries = new Map<THREE.BufferGeometry, THREE.BufferGeometry>();
  const snapshotControls: THREE.Object3D[] = [];
  modelScene.traverse((object) => {
    if (isTransformControlsPart(object)) {
      snapshotControls.push(object);
    } else if (object instanceof THREE.Mesh) {
      const original = object.geometry;
      const copy = snapshotGeometries.get(original) ?? original.clone();
      snapshotGeometries.set(original, copy);
      object.geometry = copy;
    }
  });
  snapshotControls.forEach((object) => object.removeFromParent());
  // Keep FrontSide/BackSide selection intact for WebGL. The path tracer makes
  // interior sheets double-sided for ray hits, but doing that in the raster
  // preview exposes normally hidden coplanar faces from rear camera angles.
  const prepared = prepareSceneForPathTracing(modelScene, {
    preserveMaterialSides: true,
  });
  const studio = prepareStudioScene(
    prepared.scene,
    width / height,
    options.studioSettings,
    undefined,
    true,
  );
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = options.exposure ?? 0.6;
  studio.configureShadows(renderer);
  // Retina's 2x ratio quadruples the shaded pixel count. A 1.5x cap keeps the
  // composition preview crisp without making orbiting needlessly expensive;
  // the exported still continues to render at the requested full resolution.
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(width, height, false);

  let aspectOverride = options.aspect;
  const aspect = () => aspectOverride ?? width / height;
  let view = options.view ?? { ...DEFAULT_STUDIO_VIEW };
  let camera = studio.setView(view, aspect()) as StudioCamera;
  let updating = false;
  const render = (): void => {
    if (disposed || updating) return;
    renderer.render(prepared.scene, camera);
  };
  const onChange = () => {
    if (updating || disposed) return;
    studio.sync();
    view = cameraView(camera, controls.target, studio.bounds, aspect());
    options.onViewChange?.(view);
    render();
  };
  const interactionStart = () => {
    if (options.interactionPixels && options.interactionPixels > 0) {
      const ratio = Math.min(pixelRatio, Math.sqrt(options.interactionPixels / (width * height)));
      if (ratio !== renderer.getPixelRatio()) renderer.setPixelRatio(ratio);
    }
  };
  const interactionEnd = () => {
    if (renderer.getPixelRatio() !== pixelRatio) {
      renderer.setPixelRatio(pixelRatio);
      render();
    }
  };
  const attachControls = () => {
    const next = new OrbitControls(camera, canvas);
    next.enableDamping = false;
    next.screenSpacePanning = true;
    next.addEventListener('change', onChange);
    next.addEventListener('start', interactionStart);
    next.addEventListener('end', interactionEnd);
    return next;
  };
  let controls = attachControls();
  const detachControls = () => {
    controls.removeEventListener('change', onChange);
    controls.removeEventListener('start', interactionStart);
    controls.removeEventListener('end', interactionEnd);
    controls.dispose();
  };
  const compose = () => {
    updating = true;
    const previous = camera;
    camera = studio.setView(view, aspect()) as StudioCamera;
    if (previous !== camera) {
      detachControls();
      controls = attachControls();
    }
    const distance = studioDistance(studio.bounds.radius, camera instanceof THREE.PerspectiveCamera ? camera.fov : 15);
    controls.minDistance = Math.max(studio.bounds.radius * 1.1, distance * .2 * camera.zoom / Math.min(1, aspect()));
    controls.maxDistance = distance * 10 * camera.zoom / Math.min(1, aspect());
    controls.minZoom = Math.min(1, aspect()) * .1;
    controls.maxZoom = Math.min(1, aspect()) * 5;
    controls.target.copy(viewTarget(studio.bounds, view));
    controls.update();
    updating = false;
    studio.sync();
  };
  compose();
  render();

  return {
    get camera() { return camera; },
    get view() { return view; },
    createRenderSource(): StillRenderSource {
      return { scene: modelScene, camera: camera.clone() };
    },
    resize(nextWidth: number, nextHeight: number): void {
      if (disposed) return;
      width = Math.max(1, Math.round(nextWidth));
      height = Math.max(1, Math.round(nextHeight));
      renderer.setSize(width, height, false);
      compose();
      render();
    },
    update(next: StillPreviewUpdate): void {
      if (disposed) return;
      if (next.exposure !== undefined) renderer.toneMappingExposure = next.exposure;
      if (next.studioSettings) studio.update(next.studioSettings);
      if (next.view) view = next.view;
      if (next.aspect) aspectOverride = next.aspect;
      compose();
      render();
    },
    render,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      detachControls();
      studio.dispose();
      modelScene.clear();
      snapshotGeometries.forEach(geometry => geometry.dispose());
      prepared.dispose();
      renderer.dispose();
    },
  };
}
