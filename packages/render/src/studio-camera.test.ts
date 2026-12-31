import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { cameraView, composeCamera, DEFAULT_PLACEMENT, DEFAULT_STUDIO_VIEW, viewTarget } from './studio-camera';
import { prepareStudioScene } from './still';

const bounds = new THREE.Sphere(new THREE.Vector3(5, -2, 4), 3);

describe('studio composition', () => {
  for (const projection of ['perspective', 'orthographic'] as const) {
    it.each([9 / 16, 1, 4 / 3, 16 / 9])('fits a ' + projection + ' model at aspect %s', (aspect) => {
      const view = { ...DEFAULT_STUDIO_VIEW, projection, azimuth: 27, elevation: 28 };
      const camera = composeCamera(bounds, aspect, 15, view);
      const projected = bounds.center.clone().project(camera);
      expect(projected.x).toBeCloseTo(0);
      expect(projected.y).toBeCloseTo(0);
      for (let i = 0; i < 360; ++i) {
        const point = new THREE.Vector3().setFromSphericalCoords(bounds.radius, i * .51, i * .9).add(bounds.center);
        point.project(camera);
        expect(Math.max(Math.abs(point.x), Math.abs(point.y))).toBeLessThan(1);
      }
      const pan: [number, number, number] = [.25, -.2, .15];
      const pose = { ...view, pan, zoom: 152 };
      expect(composeCamera(bounds, aspect, 23, pose, camera)).toBe(camera);
      const actual = cameraView(camera, viewTarget(bounds, pose), bounds, aspect);
      expect(actual.projection).toBe(projection);
      expect(actual.zoom).toBeCloseTo(pose.zoom);
      expect(actual.elevation).toBeCloseTo(pose.elevation);
      expect(actual.azimuth).toBeCloseTo(pose.azimuth);
      actual.pan.forEach((number, index) => expect(number).toBeCloseTo(pan[index]));
    });
  }

  it('keeps wide-angle zoom outside the product and reports the optical part of the zoom', () => {
    const view = { ...DEFAULT_STUDIO_VIEW, zoom: 500 };
    const camera = composeCamera(bounds, .5, 90, view);
    expect(camera.position.distanceTo(bounds.center)).toBeGreaterThan(bounds.radius + camera.near);
    expect(cameraView(camera, bounds.center, bounds, .5).zoom).toBeCloseTo(500);
  });

  it('preserves a captured lens and applies the same floorless backdrop below the product', () => {
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    const camera = new THREE.PerspectiveCamera(38, 1, .1, 100);
    camera.position.set(2, -5, 3);
    camera.lookAt(0, 0, 0);
    const studio = prepareStudioScene(scene, 1, { floorVisible: true }, camera);
    expect(studio.floorVisible).toBe(false);
    studio.update({ keyAngle: 25 });
    expect((studio.camera as THREE.PerspectiveCamera).fov).toBe(38);
    studio.update({ fov: 16 });
    expect((studio.camera as THREE.PerspectiveCamera).fov).toBe(16);
    expect(camera.fov).toBe(38);
    studio.dispose();
  });

  it.each(['orthographic', 'perspective'] as const)('tracks raised and tilted products in %s without losing pan', projection => {
    const create = () => {
      const scene = new THREE.Scene();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(5, .2, 1), new THREE.MeshStandardMaterial());
      mesh.position.set(4, -2, 7);
      scene.add(mesh);
      return { scene, mesh };
    };
    const { scene, mesh } = create();
    const studio = prepareStudioScene(scene, .5);
    const view = { ...DEFAULT_STUDIO_VIEW, projection, pan: [0, .02, 0] as [number, number, number] };
    const camera = studio.setView(view, .5);
    const initial = studio.target.project(camera);
    for (const height of [100, 25, 0, 100]) {
      const placement = { x: 40, y: -52, z: 76, height };
      studio.update({ placement });
      const center = mesh.getWorldPosition(new THREE.Vector3());
      expect(center.distanceTo(studio.bounds.center)).toBeLessThan(1e-8);
      expect(center.clone().project(camera).distanceTo(initial)).toBeLessThan(1e-8);
      const position = mesh.geometry.getAttribute('position');
      for (let i = 0; i < position.count; i++) {
        const point = new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld).project(camera);
        expect(Math.max(Math.abs(point.x), Math.abs(point.y))).toBeLessThan(1);
      }
      const output = prepareStudioScene(create().scene, .5, { placement }, camera);
      expect(output.target.project(output.camera).distanceTo(initial)).toBeLessThan(1e-8);
      output.dispose();
    }
    studio.dispose();
  });

  it('grounds rotated models, reuses the base through yaw, and moves the sweep behind the view', () => {
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 4, 2), new THREE.MeshStandardMaterial());
    mesh.position.set(7, 3, -4);
    scene.add(mesh);
    const studio = prepareStudioScene(scene, 1, { placement: { ...DEFAULT_PLACEMENT } });
    const floor = scene.getObjectByName('Atelier studio sweep')!;
    const bottom = () => new THREE.Box3().setFromObject(mesh, true).min.y;
    expect(bottom()).toBeCloseTo(1);
    for (const y of [0, 90, 160, 270]) {
      studio.update({ placement: { x: 33, y, z: 15, height: 10 } });
      expect(bottom()).toBeCloseTo(1 + studio.bounds.radius * .2);
    }
    studio.setView({ ...DEFAULT_STUDIO_VIEW, elevation: -90 }, 1);
    expect(floor.visible).toBe(false);
    const camera = studio.setView({ ...DEFAULT_STUDIO_VIEW, projection: 'orthographic', azimuth: 90 }, 1);
    expect(camera).toBeInstanceOf(THREE.OrthographicCamera);
    expect(floor.visible).toBe(true);
    expect(floor.rotation.y).toBeCloseTo(Math.PI * 1.5);
    studio.update({ transparent: true });
    expect(scene.background).toBeNull();
    expect(floor.visible).toBe(false);
    studio.dispose();
  });
});
