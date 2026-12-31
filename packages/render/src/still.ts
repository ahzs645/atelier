import * as THREE from 'three';
import { compositeStudio } from './composite';
import { composeCamera, DEFAULT_PLACEMENT, DEFAULT_STUDIO_VIEW, placeModel, type StudioPlacement, type StudioView } from './studio-camera';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { denoiseImage } from './denoise';
import type { DenoiseQuality } from './denoise';

export type StillRenderStage =
  | 'preparing'
  | 'sampling'
  | 'denoising'
  | 'complete';

export interface StillRenderProgress {
  stage: StillRenderStage;
  progress: number;
  sample: number;
  samples: number;
}

export interface StillRenderSource {
  scene: THREE.Scene;
  camera: THREE.Camera;
}

/** Public controls shared by the live preview and the path-traced still. */
export interface StillStudioSettings {
  backgroundColor: string;
  floorVisible: boolean;
  /** Show a clear product background, retaining only floor shadow coverage. */
  transparent?: boolean;
  placement?: StudioPlacement;
  floorColor: string;
  keyAngle: number;
  keyIntensity: number;
  fillIntensity: number;
  ambientIntensity: number;
  fov: number;
}

export const DEFAULT_STILL_STUDIO_SETTINGS: Readonly<StillStudioSettings> = {
  backgroundColor: '#ffffff',
  floorVisible: true,
  transparent: false,
  floorColor: '#f4f4f4',
  keyAngle: 60,
  keyIntensity: 8,
  fillIntensity: 4,
  ambientIntensity: 0.25,
  fov: 15,
};

export interface StillRenderOptions {
  width: number;
  height: number;
  samples?: number;
  bounces?: number;
  exposure?: number;
  autoFrame?: boolean;
  studio?: boolean;
  studioSettings?: Partial<StillStudioSettings>;
  /** Camera captured from the live studio preview. */
  studioCamera?: THREE.Camera;
  denoise?: boolean;
  denoiseQuality?: DenoiseQuality;
  denoiseWeightsUrl?: string;
  signal?: AbortSignal;
  /** Finish at the next complete sample, keeping denoise and PNG encoding. */
  finishSignal?: AbortSignal;
  /** Fast raster output uses the preview rig at the actual output resolution. */
  method?: 'path-trace' | 'screenshot';
  onProgress?: (progress: StillRenderProgress) => void;
}

export interface StillRenderResult {
  blob: Blob;
  image: ImageData;
  samples: number;
  denoised: boolean;
  denoiseError: Error | null;
}

export class RenderCancelledError extends Error {
  constructor() {
    super('Render cancelled.');
    this.name = 'RenderCancelledError';
  }
}

export function validateStillRenderOptions(options: StillRenderOptions): void {
  if (!Number.isInteger(options.width) || options.width < 16 || options.width > 4096) {
    throw new RangeError('Render width must be an integer from 16 to 4096.');
  }
  if (!Number.isInteger(options.height) || options.height < 16 || options.height > 4096) {
    throw new RangeError('Render height must be an integer from 16 to 4096.');
  }
  const samples = options.samples ?? 64;
  if (!Number.isInteger(samples) || samples < 1 || samples > 4096) {
    throw new RangeError('Render samples must be an integer from 1 to 4096.');
  }
  const bounces = options.bounces ?? 3;
  if (!Number.isInteger(bounces) || bounces < 1 || bounces > 32) {
    throw new RangeError('Render bounces must be an integer from 1 to 32.');
  }
  const exposure = options.exposure ?? 1;
  if (!Number.isFinite(exposure) || exposure < 0.05 || exposure > 4) {
    throw new RangeError('Render exposure must be from 0.05 to 4.');
  }
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new RenderCancelledError();
}

function report(
  options: StillRenderOptions,
  stage: StillRenderStage,
  progress: number,
  sample: number,
  samples: number,
): void {
  options.onProgress?.({
    stage,
    progress: THREE.MathUtils.clamp(progress, 0, 1),
    sample,
    samples,
  });
}

function cloneCameraForAspect(
  source: THREE.Camera,
  aspect: number,
): THREE.Camera {
  const camera = source.clone();
  if (camera instanceof THREE.PerspectiveCamera) {
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
  } else if (camera instanceof THREE.OrthographicCamera) {
    const height = Math.abs(camera.top - camera.bottom);
    const center = (camera.left + camera.right) / 2;
    const width = height * aspect;
    camera.left = center - width / 2;
    camera.right = center + width / 2;
    camera.updateProjectionMatrix();
  }
  camera.updateMatrixWorld(true);
  return camera;
}

function pathTracingMaterial(
  source: THREE.Material,
  preserveMaterialSides: boolean,
): THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial | null {
  if (!source.visible) {
    return new THREE.MeshStandardMaterial({
      opacity: 0,
      transparent: true,
    });
  }
  if (
    source instanceof THREE.MeshStandardMaterial
    || source instanceof THREE.MeshPhysicalMaterial
  ) {
    if (!preserveMaterialSides && source.side === THREE.BackSide) {
      const material = source.clone();
      // The direct PackCAD slab keeps both sheets on shared winding and uses
      // BackSide as a raster-only selection device. Trace the inner sheet from
      // either direction; the opaque outer sheet is physically closer from
      // the exterior, while this guarantees that inner stock and its sparse
      // alpha-tested print remain the first valid hits from the interior.
      material.side = THREE.DoubleSide;
      return material;
    }
    return source;
  }
  if (source instanceof THREE.ShadowMaterial) return null;
  const material = source as THREE.Material & {
    alphaMap?: THREE.Texture | null;
    alphaTest?: number;
    color?: THREE.Color;
    map?: THREE.Texture | null;
    opacity?: number;
    transparent?: boolean;
    vertexColors?: boolean;
  };
  return new THREE.MeshStandardMaterial({
    alphaMap: material.alphaMap ?? null,
    alphaTest: material.alphaTest ?? 0,
    color: material.color?.clone() ?? new THREE.Color(0xffffff),
    map: material.map ?? null,
    opacity: material.opacity ?? 1,
    side: source.side,
    transparent: material.transparent ?? false,
    vertexColors: material.vertexColors ?? false,
  });
}

function sliceGeometry(
  source: THREE.BufferGeometry,
  start: number,
  count: number,
): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  for (const [name, sourceAttribute] of Object.entries(source.attributes)) {
    const attribute = sourceAttribute as THREE.BufferAttribute;
    const values = new Float32Array(count * attribute.itemSize);
    for (let index = 0; index < count; index += 1) {
      const sourceIndex = start + index;
      const offset = index * attribute.itemSize;
      values[offset] = attribute.getX(sourceIndex);
      if (attribute.itemSize > 1) values[offset + 1] = attribute.getY(sourceIndex);
      if (attribute.itemSize > 2) values[offset + 2] = attribute.getZ(sourceIndex);
      if (attribute.itemSize > 3) values[offset + 3] = attribute.getW(sourceIndex);
    }
    geometry.setAttribute(
      name,
      new THREE.BufferAttribute(values, attribute.itemSize, false),
    );
  }
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function splitMultiMaterialMeshes(
  scene: THREE.Scene,
  ownedGeometries: Set<THREE.BufferGeometry>,
): void {
  const meshes: THREE.Mesh[] = [];
  scene.traverse((object) => {
    if (object instanceof THREE.Mesh && Array.isArray(object.material)) {
      meshes.push(object);
    }
  });
  for (const mesh of meshes) {
    const parent = mesh.parent;
    if (!parent || !Array.isArray(mesh.material)) continue;
    const materials = mesh.material;
    const sourceGeometry = mesh.geometry.index
      ? mesh.geometry.toNonIndexed()
      : mesh.geometry;
    const groups = sourceGeometry.groups.length > 0
      ? sourceGeometry.groups
      : [{ start: 0, count: sourceGeometry.getAttribute('position').count, materialIndex: 0 }];
    groups.forEach((group, groupIndex) => {
      const material = materials[group.materialIndex ?? 0];
      if (!material || !material.visible) return;
      const geometry = sliceGeometry(sourceGeometry, group.start, group.count);
      ownedGeometries.add(geometry);
      const primitive = new THREE.Mesh(geometry, material);
      primitive.name = `${mesh.name || 'mesh'} [material ${group.materialIndex ?? groupIndex}]`;
      primitive.position.copy(mesh.position);
      primitive.quaternion.copy(mesh.quaternion);
      primitive.scale.copy(mesh.scale);
      primitive.matrix.copy(mesh.matrix);
      primitive.matrixAutoUpdate = mesh.matrixAutoUpdate;
      primitive.matrixWorldAutoUpdate = mesh.matrixWorldAutoUpdate;
      primitive.castShadow = mesh.castShadow;
      primitive.receiveShadow = mesh.receiveShadow;
      primitive.renderOrder = mesh.renderOrder;
      primitive.frustumCulled = mesh.frustumCulled;
      primitive.layers.mask = mesh.layers.mask;
      primitive.visible = mesh.visible;
      primitive.userData = { ...mesh.userData };
      parent.add(primitive);
    });
    mesh.removeFromParent();
    if (sourceGeometry !== mesh.geometry) sourceGeometry.dispose();
  }
}

/**
 * Replaces each InstancedMesh with one mesh holding every copy. The path tracer reads only a mesh's
 * own geometry, so it would draw a single copy, untransformed. Per-instance colours are not kept.
 */
function bakeInstancedMeshes(
  scene: THREE.Scene,
  ownedGeometries: Set<THREE.BufferGeometry>,
): void {
  const meshes: THREE.InstancedMesh[] = [];
  scene.traverse((object) => {
    if (object instanceof THREE.InstancedMesh) meshes.push(object);
  });
  const matrix = new THREE.Matrix4();
  for (const mesh of meshes) {
    if (mesh.count === 0) {
      mesh.visible = false;
      continue;
    }
    const copies = Array.from({ length: mesh.count }, (_, index) => {
      mesh.getMatrixAt(index, matrix);
      return mesh.geometry.clone().applyMatrix4(matrix);
    });
    const geometry = mergeGeometries(copies);
    const copySize = (mesh.geometry.index ?? mesh.geometry.getAttribute('position')).count;
    copies.forEach((copy, index) => {
      for (const group of copy.groups) {
        geometry.addGroup(index * copySize + group.start, group.count, group.materialIndex);
      }
      copy.dispose();
    });
    ownedGeometries.add(geometry);
    const baked = new THREE.Mesh(geometry, mesh.material);
    THREE.Object3D.prototype.copy.call(baked, mesh, false);
    [...mesh.children].forEach((child) => baked.add(child));
    mesh.parent?.add(baked);
    mesh.removeFromParent();
  }
}

/** RAY_OFFSET in three-gpu-pathtracer's shaders. */
const PATH_TRACER_RAY_STEP = 1e-4;

/**
 * True for any object of a TransformControls gizmo. Uses three's own flags: a minified build
 * renames the classes.
 */
export function isTransformControlsPart(object: THREE.Object3D): boolean {
  return 'isTransformControlsRoot' in object
    || 'isTransformControlsGizmo' in object
    || 'isTransformControlsPlane' in object;
}

export function prepareSceneForPathTracing(
  source: THREE.Scene,
  options: { preserveMaterialSides?: boolean } = {},
): {
  scene: THREE.Scene;
  dispose: () => void;
} {
  const scene = source.clone(true);
  // Remove controls before asking the cloned scene to update. Their internal
  // helper subtree retains callbacks that expect the original private control
  // owner and will throw while calculating cloned world matrices.
  const clonedControls: THREE.Object3D[] = [];
  scene.traverse((object) => {
    if (isTransformControlsPart(object)) {
      clonedControls.push(object);
    }
  });
  clonedControls.forEach((object) => object.removeFromParent());
  const ownedGeometries = new Set<THREE.BufferGeometry>();
  bakeInstancedMeshes(scene, ownedGeometries);
  // Raster shadow catchers and editor-only overlays are replaced by the
  // physical studio sweep below. Leaving the catcher in the scene both hides
  // it later (ShadowMaterial is unsupported by the tracer) and incorrectly
  // expands camera framing to the helper's 12-unit square.
  scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    if (object.name === 'PackCAD locked face tint'
      || object.name === 'PackCAD selected face tint') {
      object.visible = false;
      return;
    }
    const materials = Array.isArray(object.material)
      ? object.material
      : [object.material];
    // three/examples fat lines (Line2 / LineSegments2) subclass Mesh rather
    // than THREE.Line. Their four-vertex screen-space ribbon geometry becomes
    // a large opaque quad if it is treated as an ordinary surface and its
    // LineMaterial is normalized to MeshStandardMaterial.
    if (materials.some((material) => material.type === 'LineMaterial')) {
      object.visible = false;
      return;
    }
    if (materials.length > 0 && materials.every(
      (material) => material instanceof THREE.ShadowMaterial,
    )) {
      object.visible = false;
    }
  });
  scene.updateMatrixWorld(true);
  const sceneBounds = new THREE.Box3();
  scene.traverse((object) => {
    if (object instanceof THREE.Mesh && isWorldVisible(object)) {
      sceneBounds.expandByObject(object, true);
    }
  });
  // The interactive renderer uses polygon offset for print layers. A ray
  // tracer has no depth buffer, so coincident artwork and board triangles race
  // for the same first hit, and the print needs a physical separation. The
  // tracer continues each ray (largest coordinate + 1) * 1e-4 past the surface
  // it hit, so a smaller gap would let a ray through clear artwork skip the
  // board. Keep to twice that step: on thin card a larger gap would bring the
  // print of a glued inside tab out through the wall in front of it.
  const largestCoordinate = sceneBounds.isEmpty()
    ? 0
    : Math.max(...[...sceneBounds.min.toArray(), ...sceneBounds.max.toArray()].map(Math.abs));
  const printLayerOffset = 2 * (largestCoordinate + 1) * PATH_TRACER_RAY_STEP;
  const ownedMaterials = new Set<THREE.Material>();
  splitMultiMaterialMeshes(scene, ownedGeometries);
  scene.traverse((object) => {
    // TransformControls adds an internal scene subtree whose cloned root no
    // longer has the private control reference used by updateMatrixWorld.
    // Gizmos are editor chrome in any case, so keep them out of stills.
    if (isTransformControlsPart(object)) {
      return;
    }
    if (
      object instanceof THREE.Line
      || object instanceof THREE.LineSegments
      || object instanceof THREE.Points
      || object instanceof THREE.AxesHelper
      || object instanceof THREE.GridHelper
    ) {
      object.visible = false;
      return;
    }
    if (!(object instanceof THREE.Mesh) || !isWorldVisible(object)) return;
    const sources = Array.isArray(object.material)
      ? object.material
      : [object.material];
    // Pulled toward the camera, by a slope-scaled bias or by a constant one.
    const isOverlay = (material: THREE.Material): boolean =>
      material.transparent
      && material.polygonOffset
      && (material.polygonOffsetFactor < 0
        || (material.polygonOffsetFactor === 0 && material.polygonOffsetUnits < 0));
    if (sources.some(isOverlay)) {
      // Raster polygon offset has no equivalent in ray tracing. Give print or
      // decal layers a microscopic normal offset so their coplanar base mesh
      // cannot win the same ray intersection nondeterministically.
      let geometry = ownedGeometries.has(object.geometry)
        ? object.geometry
        : object.geometry.clone();
      if (geometry.index) {
        const nonIndexed = geometry.toNonIndexed();
        if (geometry !== object.geometry) geometry.dispose();
        geometry = nonIndexed;
      }
      const position = geometry.getAttribute('position');
      const normal = geometry.getAttribute('normal');
      if (position && normal) {
        const offsetRange = (
          start: number,
          count: number,
          material: THREE.Material,
        ): void => {
          if (!isOverlay(material)) return;
          const configured = material.userData.atelierLayerOffsetDirection;
          const direction = typeof configured === 'number'
            ? Math.sign(configured)
            : material.side === THREE.BackSide
              ? -1
              : 1;
          for (let index = start; index < start + count; index += 1) {
            position.setXYZ(
              index,
              position.getX(index) + normal.getX(index) * printLayerOffset * direction,
              position.getY(index) + normal.getY(index) * printLayerOffset * direction,
              position.getZ(index) + normal.getZ(index) * printLayerOffset * direction,
            );
          }
        };
        if (geometry.groups.length > 0) {
          geometry.groups.forEach((group: {
            start: number;
            count: number;
            materialIndex?: number;
          }) => {
            const material = sources[group.materialIndex ?? 0];
            if (material) offsetRange(group.start, group.count, material);
          });
        } else if (sources[0]) {
          offsetRange(0, position.count, sources[0]);
        }
        position.needsUpdate = true;
        object.geometry = geometry;
        ownedGeometries.add(geometry);
      } else {
        geometry.dispose();
      }
    }
    const converted = sources.map((material) => pathTracingMaterial(
      material,
      options.preserveMaterialSides ?? false,
    ));
    if (converted.some((material) => material === null)) {
      object.visible = false;
      return;
    }
    converted.forEach((material, index) => {
      if (material !== sources[index] && material) ownedMaterials.add(material);
    });
    object.material = Array.isArray(object.material)
      ? converted as THREE.Material[]
      : converted[0] as THREE.Material;
  });
  return {
    scene,
    dispose: () => {
      ownedMaterials.forEach((material) => material.dispose());
      ownedGeometries.forEach((geometry) => geometry.dispose());
      scene.clear();
    },
  };
}

export interface StudioPreparation {
  camera: THREE.Camera;
  target: THREE.Vector3;
  bounds: THREE.Sphere;
  readonly floorVisible: boolean;
  setView: (view: StudioView, aspect: number) => THREE.Camera;
  sync: () => void;
  configureShadows: (renderer: THREE.WebGLRenderer) => void;
  shadowMask: (renderer: THREE.WebGLRenderer) => ImageData | undefined;
  update: (settings: Partial<StillStudioSettings>) => void;
  dispose: () => void;
}

function visibleMeshBounds(scene: THREE.Scene): THREE.Box3 {
  scene.updateMatrixWorld(true);
  const bounds = new THREE.Box3();
  scene.traverse((object) => {
    if (object instanceof THREE.Mesh && isWorldVisible(object)) {
      bounds.expandByObject(object, true);
    }
  });
  return bounds;
}

function studioEnvironment(): THREE.DataTexture {
  const width = 128;
  const height = 64;
  const data = new Float32Array(width * height * 4);
  // These are the neutral studio-gradient values used by PackCAD's source
  // renderer. Keeping the IBL gray is important: a near-white environment
  // lifts every shadow and washes the cardboard texture out at exposure 0.6.
  const top = new THREE.Color('#dadad6');
  const bottom = new THREE.Color('#9a9a96');
  const color = new THREE.Color();
  for (let y = 0; y < height; y += 1) {
    const mix = Math.pow(y / (height - 1), 0.8);
    color.copy(top).lerp(bottom, mix);
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      data[offset] = color.r;
      data[offset + 1] = color.g;
      data[offset + 2] = color.b;
      data[offset + 3] = 1;
    }
  }
  const texture = new THREE.DataTexture(
    data,
    width,
    height,
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

/** Build the source renderer's broad, curved cyclorama in model-radius units. */
function studioSweepGeometry(radius: number): THREE.BufferGeometry {
  const halfWidth = radius * 40;
  const floorFront = -radius * 28;
  const bendStart = radius;
  const bendRadius = radius * 5;
  const bendAngle = THREE.MathUtils.degToRad(45);
  const wallLength = radius * 50;
  const bendSegments = 24;
  const profile: Array<{ y: number; z: number }> = [
    { y: 0, z: floorFront },
    { y: 0, z: bendStart },
  ];
  for (let segment = 1; segment <= bendSegments; segment += 1) {
    const angle = bendAngle * (segment / bendSegments);
    profile.push({
      y: bendRadius * (1 - Math.cos(angle)),
      z: bendStart + bendRadius * Math.sin(angle),
    });
  }
  const bendTip = profile[profile.length - 1];
  profile.push({
    y: bendTip.y + wallLength * Math.sin(bendAngle),
    z: bendTip.z + wallLength * Math.cos(bendAngle),
  });

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  profile.forEach((point, index) => {
    const v = index / (profile.length - 1);
    positions.push(-halfWidth, point.y, point.z, halfWidth, point.y, point.z);
    uvs.push(0, v, 1, v);
  });
  for (let index = 0; index < profile.length - 1; index += 1) {
    const left = index * 2;
    const right = left + 1;
    const nextLeft = left + 2;
    const nextRight = left + 3;
    indices.push(left, nextRight, right, left, nextLeft, nextRight);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function resolveStudioSettings(
  settings: Partial<StillStudioSettings> = {},
): StillStudioSettings {
  return { ...DEFAULT_STILL_STUDIO_SETTINGS, ...settings };
}

export function prepareStudioScene(
  scene: THREE.Scene,
  aspect: number,
  initialSettings: Partial<StillStudioSettings> = {},
  cameraOverride?: THREE.Camera,
  rasterShadows = false,
): StudioPreparation {
  let settings = resolveStudioSettings(initialSettings);
  const bounds = visibleMeshBounds(scene);
  if (bounds.isEmpty()) {
    throw new Error('The scene has no visible mesh to render.');
  }
  const sphere = bounds.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 1e-4);
  const center = sphere.center;
  const groundBounds = new THREE.Box3();
  const groundVertex = new THREE.Vector3();
  const groundThreshold = bounds.min.y + radius * 0.08;
  scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh) || !isWorldVisible(object)) return;
    const position = object.geometry.getAttribute('position');
    if (!position) return;
    for (let index = 0; index < position.count; index += 1) {
      groundVertex.fromBufferAttribute(position, index).applyMatrix4(object.matrixWorld);
      if (groundVertex.y <= groundThreshold) groundBounds.expandByPoint(groundVertex);
    }
  });
  const groundCenter = groundBounds.isEmpty()
    ? center.clone()
    : groundBounds.getCenter(new THREE.Vector3());

  const removedLights: THREE.Light[] = [];
  scene.traverse((object) => {
    if (object instanceof THREE.Light) removedLights.push(object);
  });
  removedLights.forEach((light) => light.removeFromParent());

  // Keep a fixed pivot in model space. Grounding a tilted model or raising
  // it changes the world-space orbit target without changing the user's pan.
  sphere.radius = radius;
  const modelBounds = sphere.clone();
  const product = new THREE.Group();
  product.name = 'Atelier studio product';
  product.add(...scene.children.slice());
  scene.add(product);
  let cachedBase: number | undefined;
  const place = () => {
    cachedBase = placeModel(product, modelBounds, bounds.min.y, settings.placement ?? DEFAULT_PLACEMENT, cachedBase);
    center.copy(modelBounds.center).applyMatrix4(product.matrixWorld);
  };
  if (settings.placement) place();
  const contactCenter = new THREE.Vector3();

  // A captured preview camera already includes the initial placement.
  let camera = cameraOverride
    ? cloneCameraForAspect(cameraOverride, aspect)
    : composeCamera(sphere, aspect, settings.fov, DEFAULT_STUDIO_VIEW);
  const forward = new THREE.Vector3();
  const azimuth = () => {
    camera.getWorldDirection(forward);
    return Math.atan2(-forward.x, -forward.z);
  };
  let cameraAzimuthDegrees = THREE.MathUtils.radToDeg(azimuth());

  const lightPosition = (
    azimuthDegrees: number,
    elevationDegrees: number,
    distanceRadii: number,
  ): THREE.Vector3 => {
    const azimuth = THREE.MathUtils.degToRad(azimuthDegrees);
    const elevation = THREE.MathUtils.degToRad(elevationDegrees);
    const horizontal = Math.cos(elevation) * distanceRadii * radius;
    return center.clone().add(new THREE.Vector3(
      horizontal * Math.sin(azimuth),
      Math.sin(elevation) * distanceRadii * radius,
      horizontal * Math.cos(azimuth),
    ));
  };
  const key = new THREE.RectAreaLight(
    '#eef4ff',
    settings.keyIntensity,
    3.5 * radius,
    3.5 * radius,
  );
  key.name = 'Atelier studio key';
  key.position.copy(lightPosition(
    cameraAzimuthDegrees + settings.keyAngle,
    35,
    3.4,
  ));
  key.lookAt(center);
  const fill = new THREE.RectAreaLight(
    '#fefefe',
    settings.fillIntensity,
    5.6 * radius,
    5.6 * radius,
  );
  fill.name = 'Atelier studio fill';
  const fillAngle = (): number => settings.keyAngle >= 0
    ? settings.keyAngle - 90
    : settings.keyAngle + 90;
  fill.position.copy(lightPosition(
    cameraAzimuthDegrees + fillAngle(),
    18,
    6.7,
  ));
  fill.lookAt(center);
  scene.add(key, fill);

  // Rect area lights are faithful in the path tracer, but WebGL does not cast
  // shadows from them. The preview gets a low-energy directional surrogate so
  // the automatic studio floor still communicates contact and depth.
  const shadowTarget = new THREE.Object3D();
  shadowTarget.position.copy(center);
  const previewShadow = new THREE.DirectionalLight('#eef4ff', 0);
  previewShadow.name = 'Atelier studio preview shadow';
  previewShadow.target = shadowTarget;
  previewShadow.castShadow = rasterShadows;
  previewShadow.shadow.mapSize.set(1024, 1024);
  previewShadow.shadow.camera.left = -radius * 3;
  previewShadow.shadow.camera.right = radius * 3;
  previewShadow.shadow.camera.top = radius * 3;
  previewShadow.shadow.camera.bottom = -radius * 3;
  previewShadow.shadow.camera.near = radius * 0.01;
  previewShadow.shadow.camera.far = radius * 12;
  previewShadow.shadow.radius = 6;
  previewShadow.shadow.bias = -0.00005;
  previewShadow.shadow.normalBias = radius * 0.00015;
  if (rasterShadows) scene.add(shadowTarget, previewShadow);

  const floorGeometry = studioSweepGeometry(radius);
  const floorMaterial = new THREE.MeshStandardMaterial({
    color: settings.floorColor,
    metalness: 0,
    roughness: 1,
    side: THREE.DoubleSide,
  });
  const shadowMaterial = new THREE.ShadowMaterial({ opacity: 0.34, side: THREE.DoubleSide, depthWrite: false });
  const floor = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(floorGeometry, floorMaterial);
  floor.name = 'Atelier studio sweep';
  floor.rotation.y = azimuth() + Math.PI;
  floor.position.set(center.x, bounds.min.y - radius * 0.00075, center.z);
  floor.receiveShadow = true;
  scene.add(floor);

  // One smoothly filtered footprint supplements the raster shadow. A texture
  // avoids seams at the shared center of a transparent triangle fan.
  const size = 64;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; ++y) {
    for (let x = 0; x < size; ++x) {
      const u = (x + .5) * 2 / size - 1;
      const v = (y + .5) * 2 / size - 1;
      const falloff = Math.max(0, 1 - u * u - v * v);
      pixels[(y * size + x) * 4 + 1] = Math.round(255 * falloff * falloff);
    }
  }
  const footprint = new THREE.DataTexture(pixels, size, size);
  footprint.magFilter = footprint.minFilter = THREE.LinearFilter;
  footprint.needsUpdate = true;
  const contactShadow = new THREE.Mesh(
    new THREE.PlaneGeometry(radius * 1.8, radius * 1.64),
    new THREE.MeshBasicMaterial({
      color: '#0e0f13', alphaMap: footprint, opacity: .42, depthWrite: false, transparent: true,
    }),
  );
  contactShadow.name = 'Atelier studio contact shadow';
  contactShadow.rotation.x = -Math.PI / 2;
  contactShadow.renderOrder = 1;
  if (rasterShadows) scene.add(contactShadow);

  if (rasterShadows) {
    scene.traverse((object) => {
      if (
        object instanceof THREE.Mesh
        && object !== floor
        && object !== contactShadow
      ) {
        object.castShadow = true;
        object.receiveShadow = true;
      }
    });
  }

  const configureShadows = (renderer: THREE.WebGLRenderer) => {
    renderer.shadowMap.enabled = true;
    const soft = renderer.extensions.has('EXT_color_buffer_float');
    renderer.shadowMap.type = soft ? THREE.VSMShadowMap : THREE.PCFShadowMap;
    if (soft) {
      previewShadow.shadow.mapSize.set(512, 512);
      previewShadow.shadow.radius = 18;
      previewShadow.shadow.blurSamples = 16;
      previewShadow.shadow.bias = -.001;
      previewShadow.shadow.normalBias = radius * .002;
    }
  };

  const environment = studioEnvironment();
  scene.environment = environment;
  scene.environmentIntensity = settings.ambientIntensity;
  scene.background = new THREE.Color(settings.backgroundColor);

  let shadowOnly = false;
  const sync = (): void => {
    // Keep the curved sweep behind the subject. Underneath the package
    // the floor would occlude the entire image, so suspend it for that view.
    const angle = azimuth();
    cameraAzimuthDegrees = THREE.MathUtils.radToDeg(angle);
    floor.rotation.y = angle + Math.PI;
    const floorInView = settings.floorVisible && camera.position.y > floor.position.y;
    const useShadow = rasterShadows || shadowOnly;
    // In WebGL, RectAreaLight cannot cast shadows. Transfer part of the key's
    // energy to the directional surrogate rather than adding a nearly
    // invisible shadow light on top of the full area-light contribution.
    key.intensity = useShadow
      ? settings.keyIntensity * 0.65
      : settings.keyIntensity;
    key.position.copy(lightPosition(
      cameraAzimuthDegrees + settings.keyAngle,
      35,
      3.4,
    ));
    key.lookAt(center);
    fill.intensity = settings.fillIntensity;
    fill.position.copy(lightPosition(
      cameraAzimuthDegrees + fillAngle(),
      18,
      6.7,
    ));
    fill.lookAt(center);
    previewShadow.intensity = useShadow ? settings.keyIntensity * 0.35 : 0;
    previewShadow.position.copy(lightPosition(
      cameraAzimuthDegrees + settings.keyAngle,
      35,
      5,
    ));
    shadowTarget.position.copy(center);
    previewShadow.target.updateMatrixWorld();
    floor.visible = floorInView && (!settings.transparent || useShadow);
    floor.material = settings.transparent ? shadowMaterial : floorMaterial;
    floorMaterial.color.set(settings.floorColor);
    // Tilted poses rest on a different set of vertices.
    const tilted = settings.placement?.x || settings.placement?.z;
    contactCenter.copy(tilted ? modelBounds.center : groundCenter).applyMatrix4(product.matrixWorld);
    contactShadow.position.set(
      contactCenter.x,
      // Above the receiver, but still below the lowest model vertex. This
      // prevents the decal from clipping through the cardboard while orbiting.
      floor.position.y + radius * 0.00025,
      contactCenter.z,
    );
    contactShadow.visible = useShadow && floorInView && !(settings.placement?.height);
  };

  const update = (next: Partial<StillStudioSettings>): void => {
    const old = settings.placement ?? DEFAULT_PLACEMENT;
    settings = { ...settings, ...next };
    const pose = settings.placement ?? DEFAULT_PLACEMENT;
    const tilt = pose.x !== old.x || pose.z !== old.z;
    if (tilt) cachedBase = undefined;
    if (tilt || pose.y !== old.y || pose.height !== old.height) {
      const previousHeight = center.y;
      place();
      camera.position.y += center.y - previousHeight;
    }
    sync();
    scene.environmentIntensity = settings.ambientIntensity;
    scene.background = settings.transparent ? null : new THREE.Color(settings.backgroundColor);
    if (camera instanceof THREE.PerspectiveCamera && next.fov !== undefined) {
      camera.fov = settings.fov;
      camera.updateProjectionMatrix();
    }
    camera.updateMatrixWorld(true);
  };
  update({});

  return {
    get camera() { return camera; },
    bounds: sphere,
    get target() { return center.clone(); },
    get floorVisible() { return floor.visible; },
    setView(view, aspect) {
      camera = composeCamera(sphere, aspect, settings.fov, view, camera);
      sync();
      return camera;
    },
    sync,
    configureShadows,
    shadowMask(renderer) {
      if (!settings.transparent || !settings.floorVisible || camera.position.y <= floor.position.y) return;
      // A shadow-only receiver preserves the alpha of the studio background.
      // Trace only the product. Reuse the preview rig for the shadow matte.
      const original = new Map<THREE.Material, boolean>();
      const casters = new Map<THREE.Mesh, boolean>();
      const oldShadows = renderer.shadowMap.enabled;
      const oldType = renderer.shadowMap.type;
      shadowOnly = true;
      try {
        product.traverseVisible((object) => {
          if (!(object instanceof THREE.Mesh)) return;
          casters.set(object, object.castShadow);
          object.castShadow = true;
          for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
            if (!original.has(material)) original.set(material, material.colorWrite);
            material.colorWrite = false;
          }
        });
        configureShadows(renderer);
        previewShadow.castShadow = true;
        scene.add(shadowTarget, previewShadow, contactShadow);
        sync();
        renderer.setRenderTarget(null);
        renderer.setClearColor(0, 0);
        renderer.clear();
        renderer.render(scene, camera);
        return canvasImageData(renderer.domElement);
      } finally {
        original.forEach((colorWrite, material) => { material.colorWrite = colorWrite; });
        casters.forEach((cast, mesh) => { mesh.castShadow = cast; });
        shadowOnly = false;
        previewShadow.castShadow = rasterShadows;
        if (!rasterShadows) scene.remove(shadowTarget, previewShadow, contactShadow);
        renderer.shadowMap.enabled = oldShadows;
        renderer.shadowMap.type = oldType;
        sync();
      }
    },
    update,
    dispose: () => {
      key.removeFromParent();
      fill.removeFromParent();
      floor.removeFromParent();
      contactShadow.removeFromParent();
      previewShadow.removeFromParent();
      shadowTarget.removeFromParent();
      key.dispose();
      fill.dispose();
      floorGeometry.dispose();
      floorMaterial.dispose();
      shadowMaterial.dispose();
      contactShadow.geometry.dispose();
      contactShadow.material.dispose();
      footprint.dispose();
      previewShadow.dispose();
      environment.dispose();
    },
  };
}

function isWorldVisible(object: THREE.Object3D): boolean {
  let current: THREE.Object3D | null = object;
  while (current) {
    if (!current.visible) return false;
    current = current.parent;
  }
  return true;
}

function frameOrthographicCamera(
  camera: THREE.OrthographicCamera,
  scene: THREE.Scene,
  padding = 1.15,
): void {
  scene.updateMatrixWorld(true);
  const bounds = new THREE.Box3();
  scene.traverse((object) => {
    if (object instanceof THREE.Mesh && isWorldVisible(object)) {
      bounds.expandByObject(object, true);
    }
  });
  if (bounds.isEmpty()) return;

  const center = bounds.getCenter(new THREE.Vector3());
  const direction = camera.getWorldDirection(new THREE.Vector3());
  const distance = Math.max(camera.position.distanceTo(center), 0.001);
  camera.position.copy(center).addScaledVector(direction, -distance);
  camera.lookAt(center);
  camera.updateMatrixWorld(true);

  const size = bounds.getSize(new THREE.Vector3());
  const boxCenter = bounds.getCenter(new THREE.Vector3());
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const x of [-0.5, 0.5]) {
    for (const y of [-0.5, 0.5]) {
      for (const z of [-0.5, 0.5]) {
        const corner = new THREE.Vector3(
          boxCenter.x + size.x * x,
          boxCenter.y + size.y * y,
          boxCenter.z + size.z * z,
        ).applyMatrix4(camera.matrixWorldInverse);
        minX = Math.min(minX, corner.x);
        maxX = Math.max(maxX, corner.x);
        minY = Math.min(minY, corner.y);
        maxY = Math.max(maxY, corner.y);
      }
    }
  }
  const projectedWidth = Math.max(maxX - minX, 0.0001);
  const projectedHeight = Math.max(maxY - minY, 0.0001);
  camera.zoom = Math.min(
    Math.abs(camera.right - camera.left) / (projectedWidth * padding),
    Math.abs(camera.top - camera.bottom) / (projectedHeight * padding),
  );
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
}

// three-gpu-pathtracer 0.0.28 leaves its freshly allocated gradient
// uninitialized if the requested color matches its initial white top stop.
// Send an initialized constant map to the tracer. Preserve the linear color
// values and leave the original background in place for the raster guides.
export function solidTraceBackground(color: THREE.Color): THREE.DataTexture {
  const { r, g, b } = color;
  const texture = new THREE.DataTexture(
    new Float32Array([r, g, b, 1, r, g, b, 1]),
    2, 1, THREE.RGBAFormat, THREE.FloatType,
  );
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

type OutputCanvas = HTMLCanvasElement | OffscreenCanvas;

export function outputCanvas(width: number, height: number): OutputCanvas {
  if (typeof document === 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function canvasImageData(canvas: OutputCanvas): ImageData {
  const output = outputCanvas(canvas.width, canvas.height);
  const context = output.getContext('2d', { willReadFrequently: true });
  if (!context || !('drawImage' in context)) throw new Error('Could not create the render output canvas.');
  context.drawImage(canvas, 0, 0);
  return context.getImageData(0, 0, output.width, output.height);
}

export function imageDataBlob(image: ImageData): Promise<Blob> {
  const canvas = outputCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  if (!context || !('putImageData' in context)) throw new Error('Could not create the PNG output canvas.');
  context.putImageData(image, 0, 0);
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('PNG encoding failed.'));
    }, 'image/png');
  });
}

function rasterGuide(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  kind: 'albedo' | 'normal',
): ImageData {
  const previousToneMapping = renderer.toneMapping;
  const previousOverride = scene.overrideMaterial;
  const replacements: Array<{
    mesh: THREE.Mesh;
    material: THREE.Material | THREE.Material[];
  }> = [];
  const owned: THREE.Material[] = [];
  try {
    renderer.toneMapping = THREE.NoToneMapping;
    if (kind === 'normal') {
      const normalMaterial = new THREE.MeshNormalMaterial();
      normalMaterial.toneMapped = false;
      owned.push(normalMaterial);
      scene.overrideMaterial = normalMaterial;
    } else {
      scene.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        const original = object.material;
        const sourceMaterials = Array.isArray(original) ? original : [original];
        const guideMaterials = sourceMaterials.map((source) => {
          const material = source as THREE.Material & {
            alphaTest?: number;
            color?: THREE.Color;
            map?: THREE.Texture | null;
            opacity?: number;
            transparent?: boolean;
          };
          const guide = new THREE.MeshBasicMaterial({
            alphaTest: material.alphaTest ?? 0,
            color: material.color?.clone() ?? new THREE.Color(0xffffff),
            map: material.map ?? null,
            opacity: material.opacity ?? 1,
            side: source.side,
            transparent: material.transparent ?? false,
          });
          guide.toneMapped = false;
          owned.push(guide);
          return guide;
        });
        replacements.push({ mesh: object, material: original });
        object.material = Array.isArray(original)
          ? guideMaterials
          : guideMaterials[0];
      });
    }
    renderer.setRenderTarget(null);
    renderer.clear();
    renderer.render(scene, camera);
    return canvasImageData(renderer.domElement);
  } finally {
    scene.overrideMaterial = previousOverride;
    replacements.forEach(({ mesh, material }) => {
      mesh.material = material;
    });
    owned.forEach((material) => material.dispose());
    renderer.toneMapping = previousToneMapping;
  }
}

export async function renderStill(
  source: StillRenderSource,
  options: StillRenderOptions,
): Promise<StillRenderResult> {
  validateStillRenderOptions(options);
  assertNotAborted(options.signal);
  const samples = options.method === 'screenshot' ? 1 : options.samples ?? 64;
  report(options, 'preparing', 0, 0, samples);

  const screenshot = options.method === 'screenshot';
  const canvas = outputCanvas(options.width, options.height);
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: screenshot,
    alpha: true,
    preserveDrawingBuffer: true,
  });
  let prepared: ReturnType<typeof prepareSceneForPathTracing> | undefined;
  let studio: ReturnType<typeof prepareStudioScene> | undefined;
  try {
    renderer.setPixelRatio(1);
    renderer.setSize(options.width, options.height, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = options.exposure ?? (options.studio ? 0.35 : 1);

    const aspect = options.width / options.height;
    prepared = prepareSceneForPathTracing(source.scene, { preserveMaterialSides: screenshot });
    if (options.studio) {
      studio = prepareStudioScene(prepared.scene, aspect, options.studioSettings, options.studioCamera, screenshot);
    }
    const camera = studio?.camera ?? cloneCameraForAspect(source.camera, aspect);
    if (!studio && options.autoFrame && camera instanceof THREE.OrthographicCamera) {
      frameOrthographicCamera(camera, prepared.scene);
    }
    if (screenshot) {
      studio?.configureShadows(renderer);
      renderer.render(prepared.scene, camera);
      const image = canvasImageData(canvas);
      const blob = await imageDataBlob(image);
      assertNotAborted(options.signal);
      report(options, 'complete', 1, 1, 1);
      return { blob, image, samples: 1, denoised: false, denoiseError: null };
    }
    return await traceImage(renderer, prepared.scene, camera, studio, options, samples);
  } finally {
    studio?.dispose();
    prepared?.dispose();
    renderer.dispose();
    // This canvas is private to the job. Release its context even if setup failed.
    renderer.forceContextLoss();
  }
}

/** Only count a sample after the device has finished it. Without a fence
 * a fast worker can queue every frame ahead of a slow GPU, which makes
 * progress and Finish sampling ineffective. Poll without blocking the UI. */
async function waitForSample(renderer: THREE.WebGLRenderer, signal?: AbortSignal) {
  const gl = renderer.getContext();
  if (!('fenceSync' in gl)) throw new Error('Path tracing requires WebGL 2.');
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence) throw new Error('Unable to track GPU progress.');
  try {
    gl.flush();
    let delay = 0;
    while (true) {
      // WebGL cannot signal a new fence in the same task.
      await new Promise(resolve => setTimeout(resolve, delay));
      assertNotAborted(signal);
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.WAIT_FAILED || gl.isContextLost()) throw new Error('The render context was lost.');
      if (status !== gl.TIMEOUT_EXPIRED) return;
      delay = Math.min(16, delay + 2);
    }
  } finally {
    gl.deleteSync(fence);
  }
}

async function traceImage(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  studio: ReturnType<typeof prepareStudioScene> | undefined,
  options: StillRenderOptions,
  samples: number,
): Promise<StillRenderResult> {
  const canvas = renderer.domElement;
  // Screenshots, turntables and preview-only users do not need the tracer.
  const { WebGLPathTracer } = await import('three-gpu-pathtracer');
  assertNotAborted(options.signal);
  const pathTracer = new WebGLPathTracer(renderer);
  pathTracer.bounces = options.bounces ?? 3;
  pathTracer.filterGlossyFactor = 0.5;
  pathTracer.renderDelay = 0;
  pathTracer.fadeDuration = 0;
  pathTracer.minSamples = 1;
  pathTracer.dynamicLowRes = false;
  pathTracer.rasterizeScene = false;
  pathTracer.tiles.set(2, 2);
  pathTracer.renderToCanvas = false;

  const background = scene.background;
  // A solid floorless backdrop is a requested display color. Composite it
  // after tone mapping so white reads as white at every exposure.
  const solid = studio && !studio.floorVisible && background instanceof THREE.Color
    ? background.getHex(THREE.SRGBColorSpace) : undefined;
  const constant = studio && solid === undefined && background instanceof THREE.Color
    ? solidTraceBackground(background)
    : null;
  try {
    if (solid !== undefined) scene.background = null;
    else if (constant) scene.background = constant;
    pathTracer.setScene(scene, camera, {
      onProgress: (progress) => report(
        options,
        'preparing',
        progress,
        0,
        samples,
      ),
    });
    scene.background = background;
    assertNotAborted(options.signal);
    pathTracer.reset();
    let previousSamples = pathTracer.samples;
    let stalledSince = performance.now();
    const worker = typeof document === 'undefined';
    while (pathTracer.samples < samples) {
      assertNotAborted(options.signal);
      pathTracer.renderSample();
      if (pathTracer.samples === previousSamples) {
        if (performance.now() - stalledSince > 30_000) {
          throw new Error('Path tracer did not make progress for 30 seconds.');
        }
        // Shader compilation can span many frames.
        await new Promise(resolve => setTimeout(resolve, 16));
        continue;
      }
      previousSamples = pathTracer.samples;
      if (Number.isInteger(pathTracer.samples)) {
        await waitForSample(renderer, options.signal);
        report(options, 'sampling', pathTracer.samples / samples, pathTracer.samples, samples);
        if (options.finishSignal?.aborted) break;
      } else if (!worker) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      stalledSince = performance.now();
    }
    // Tone-map the completed target once. Pausing skips accumulation and
    // presents the same full sample for normal and early completion.
    pathTracer.pausePathTracing = true;
    pathTracer.renderToCanvas = true;
    pathTracer.renderSample();
    const rendered = Math.min(samples, Math.floor(pathTracer.samples));
    let image = canvasImageData(canvas);
    let denoised = false;
    let denoiseError: Error | null = null;
    if (options.denoise ?? true) {
      report(options, 'denoising', 0, rendered, samples);
      try {
        const albedo = rasterGuide(
          renderer,
          scene,
          camera,
          'albedo',
        );
        const normal = rasterGuide(
          renderer,
          scene,
          camera,
          'normal',
        );
        image = await denoiseImage(image, {
          albedo,
          normal,
          quality: options.denoiseQuality ?? 'balanced',
          weightsUrl: options.denoiseWeightsUrl,
          signal: options.signal,
          onProgress: (progress) => report(
            options,
            'denoising',
            progress,
            rendered,
            samples,
          ),
        });
        denoised = true;
      } catch (error) {
        assertNotAborted(options.signal);
        denoiseError = error instanceof Error ? error : new Error(String(error));
      }
    }
    assertNotAborted(options.signal);
    if (solid !== undefined) {
      compositeStudio(image, undefined, [solid >> 16, (solid >> 8) & 255, solid & 255]);
    } else if (studio && options.studioSettings?.transparent) {
      compositeStudio(image, studio.shadowMask(renderer));
    }
    const blob = await imageDataBlob(image);
    assertNotAborted(options.signal);
    report(options, 'complete', 1, rendered, samples);
    return {
      blob,
      image,
      samples: rendered,
      denoised,
      denoiseError,
    };
  } finally {
    pathTracer.dispose();
    constant?.dispose();
  }
}
