import * as THREE from 'three';

export type StudioProjection = 'perspective' | 'orthographic';
export interface StudioView {
  projection: StudioProjection;
  /** Clockwise from +Z, in degrees. */
  azimuth: number;
  /** Degrees above the horizon. */
  elevation: number;
  /** 100 frames the bounding sphere along the shorter edge. */
  zoom: number;
  /** World-space offset of the orbit center, in model radii. */
  pan: [number, number, number];
}

export const DEFAULT_STUDIO_VIEW: Readonly<StudioView> = {
  projection: 'perspective', azimuth: -145, elevation: 18, zoom: 100, pan: [0, 0, 0],
};

export interface StudioPlacement {
  /** Degrees about the model center. Y is the vertical axis. */
  x: number;
  y: number;
  z: number;
  /** Clearance above the ground, as a percentage of the unrotated model diameter. */
  height: number;
}

export const DEFAULT_PLACEMENT: Readonly<StudioPlacement> = { x: 0, y: 0, z: 0, height: 0 };

export const studioViews = {
  Front: [0, 0], Back: [180, 0], Left: [-90, 0], Right: [90, 0],
  Top: [0, 90], Bottom: [0, -90], Corner: [45, 35.2644],
} as const;

export type StudioCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;
const { clamp, degToRad, radToDeg } = THREE.MathUtils;

export function viewTarget(bounds: THREE.Sphere, view: StudioView): THREE.Vector3 {
  return new THREE.Vector3(...view.pan).multiplyScalar(bounds.radius).add(bounds.center);
}

export function studioDistance(radius: number, fov: number): number {
  return radius * 1.05 / Math.sin(degToRad(fov) / 2);
}

/** Frame against the requested output aspect, never the surrounding UI panel. */
export function composeCamera(
  bounds: THREE.Sphere,
  aspect: number,
  fov: number,
  view: StudioView,
  existing?: THREE.Camera,
): StudioCamera {
  if (!Number.isFinite(aspect) || aspect <= 0) throw new RangeError('Invalid camera aspect.');
  const radius = Math.max(bounds.radius, .0001);
  const distance = studioDistance(radius, fov);
  const zoom = clamp(view.zoom, 10, 500) / 100;
  const fit = Math.min(1, aspect);
  const target = viewTarget(bounds, view);
  const ortho = view.projection === 'orthographic';
  // Wide lenses can dolly inside the product at high zoom. Finish the
  // zoom optically if a physical dolly would cross the bounding sphere.
  const orbitalDistance = ortho ? distance : Math.max(radius * 1.1, distance / zoom);
  let camera: StudioCamera;
  if (ortho) {
    const half = radius * 1.05;
    camera = existing instanceof THREE.OrthographicCamera ? existing : new THREE.OrthographicCamera();
    camera.left = -half * aspect;
    camera.right = half * aspect;
    camera.top = half;
    camera.bottom = -half;
    camera.zoom = zoom * fit;
  } else {
    camera = existing instanceof THREE.PerspectiveCamera ? existing : new THREE.PerspectiveCamera();
    camera.fov = fov;
    camera.aspect = aspect;
    camera.zoom = fit * Math.max(1, zoom * orbitalDistance / distance);
  }
  // A near plane a thousandth of a model radius away loses so much depth
  // precision that contact shadows fight the floor and print fights stock.
  camera.near = radius * .05;
  camera.far = Math.max(distance * 12, orbitalDistance + radius * 100);
  camera.position.setFromSphericalCoords(orbitalDistance,
    degToRad(90 - clamp(view.elevation, -89.9999, 89.9999)), degToRad(view.azimuth)).add(target);
  camera.lookAt(target);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return camera;
}

/** Recover the numerical pose after OrbitControls has moved, zoomed or panned. */
export function cameraView(
  camera: StudioCamera, target: THREE.Vector3, bounds: THREE.Sphere, aspect: number,
): StudioView {
  const spherical = new THREE.Spherical().setFromVector3(camera.position.clone().sub(target));
  const ortho = camera instanceof THREE.OrthographicCamera;
  const zoom = ortho ? camera.zoom / Math.min(1, aspect)
    : studioDistance(bounds.radius, camera.fov) * camera.zoom / (spherical.radius * Math.min(1, aspect));
  return {
    projection: ortho ? 'orthographic' : 'perspective',
    azimuth: radToDeg(spherical.theta),
    elevation: 90 - radToDeg(spherical.phi),
    zoom: 100 * zoom,
    pan: target.clone().sub(bounds.center).divideScalar(bounds.radius).toArray(),
  };
}

/** Place a disposable product subtree without mutating the authored model. */
export function placeModel(
  root: THREE.Group, bounds: THREE.Sphere, floorY: number, placement: StudioPlacement,
  cachedBase?: number,
): number {
  const { x, y, z, height } = placement;
  root.rotation.set(degToRad(x), degToRad(y), degToRad(z), 'YXZ');
  root.position.copy(bounds.center).applyQuaternion(root.quaternion).negate().add(bounds.center);
  root.updateMatrixWorld(true);
  // Yaw is applied last. It changes the footprint but never the lowest Y,
  // so turntable frames can reuse this scan of the rotated vertex positions.
  let low = cachedBase ?? Infinity;
  const point = new THREE.Vector3();
  if (cachedBase === undefined) root.traverseVisible((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const positions = object.geometry.getAttribute('position');
    if (!positions) return;
    for (let i = 0; i < positions.count; ++i) {
      low = Math.min(low, point.fromBufferAttribute(positions, i).applyMatrix4(object.matrixWorld).y);
    }
  });
  if (Number.isFinite(low)) root.position.y += floorY - low + Math.max(height, 0) * bounds.radius / 50;
  root.updateMatrixWorld(true);
  return low;
}
