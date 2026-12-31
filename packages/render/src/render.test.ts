import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { clampFireflies } from './denoise';
import {
  prepareSceneForPathTracing,
  prepareStudioScene,
  solidTraceBackground,
  validateStillRenderOptions,
} from './still';

class TestImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(dataOrWidth: Uint8ClampedArray | number, widthOrHeight: number, height?: number) {
    if (typeof dataOrWidth === 'number') {
      this.width = dataOrWidth;
      this.height = widthOrHeight;
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
    } else {
      this.data = dataOrWidth;
      this.width = widthOrHeight;
      this.height = height ?? 0;
    }
  }
}

const originalImageData = globalThis.ImageData;

beforeEach(() => {
  globalThis.ImageData = TestImageData as unknown as typeof ImageData;
});

afterEach(() => {
  globalThis.ImageData = originalImageData;
});

describe('clampFireflies', () => {
  it('reduces an isolated hot pixel while preserving its alpha', () => {
    const data = new Uint8ClampedArray(3 * 3 * 4);
    for (let offset = 0; offset < data.length; offset += 4) {
      data[offset] = 20;
      data[offset + 1] = 20;
      data[offset + 2] = 20;
      data[offset + 3] = 255;
    }
    const center = (1 * 3 + 1) * 4;
    data[center] = 255;
    data[center + 1] = 255;
    data[center + 2] = 255;

    const result = clampFireflies(new ImageData(data, 3, 3));

    expect(result.data[center]).toBe(20);
    expect(result.data[center + 1]).toBe(20);
    expect(result.data[center + 2]).toBe(20);
    expect(result.data[center + 3]).toBe(255);
  });
});

describe('validateStillRenderOptions', () => {
  it('accepts a bounded render request', () => {
    expect(() => validateStillRenderOptions({
      width: 400,
      height: 300,
      samples: 20,
      bounces: 3,
    })).not.toThrow();
  });

  it('rejects invalid dimensions and sample counts', () => {
    expect(() => validateStillRenderOptions({ width: 0, height: 300 })).toThrow(/width/);
    expect(() => validateStillRenderOptions({ width: 400, height: 300, samples: 0 })).toThrow(/samples/);
  });
});

describe('prepareSceneForPathTracing', () => {
  it('separates raster polygon-offset print layers from their substrate', () => {
    const scene = new THREE.Scene();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0,
      10, 0, 0,
      0, 10, 0,
    ], 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute([
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
    ], 3));
    const base = new THREE.Mesh(
      geometry,
      new THREE.MeshStandardMaterial(),
    );
    const printMaterial = new THREE.MeshStandardMaterial({
      transparent: true,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const print = new THREE.Mesh(geometry, printMaterial);
    print.name = 'PackCAD print artwork';
    scene.add(base, print);

    const prepared = prepareSceneForPathTracing(scene);
    const preparedPrint = prepared.scene.getObjectByName(print.name) as THREE.Mesh;
    const preparedPosition = preparedPrint.geometry.getAttribute('position');
    expect(preparedPosition.getZ(0)).toBeGreaterThan(0.001);
    expect((base.geometry.getAttribute('position')).getZ(0)).toBe(0);

    prepared.dispose();
    geometry.dispose();
    base.material.dispose();
    printMaterial.dispose();
  });

  it('drops transform gizmos from a scene whose class names were minified', () => {
    const helper = new TransformControls(new THREE.PerspectiveCamera()).getHelper();
    const name = Object.getOwnPropertyDescriptor(helper.constructor, 'name')!;
    Object.defineProperty(helper.constructor, 'name', { ...name, value: 'q' });
    try {
      const source = new THREE.Scene();
      source.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()), helper);
      const prepared = prepareSceneForPathTracing(source);
      expect(prepared.scene.children).toHaveLength(1);
      expect(source.children).toContain(helper);
      prepared.dispose();
    } finally {
      Object.defineProperty(helper.constructor, 'name', name);
    }
  });

  it('draws every copy of an instanced mesh where it stands', () => {
    const source = new THREE.Scene();
    const stitches = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial(), 2,
    );
    stitches.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-5, 0, 0));
    stitches.setMatrixAt(1, new THREE.Matrix4().makeScale(1, 0.1, 1).setPosition(5, 0, 0));
    stitches.position.z = 2;
    const parent = new THREE.Group();
    parent.position.y = 3;
    source.add(parent.add(stitches));
    const prepared = prepareSceneForPathTracing(source);
    const meshes: THREE.Mesh[] = [];
    prepared.scene.traverse((object) => {
      if (object instanceof THREE.Mesh) meshes.push(object);
    });
    expect(meshes).toHaveLength(1);
    expect(meshes[0]).not.toBeInstanceOf(THREE.InstancedMesh);
    expect(meshes[0].geometry.index!.count).toBe(2 * stitches.geometry.index!.count);
    const vertices = meshes[0].geometry.getAttribute('position');
    const boxes = [new THREE.Box3(), new THREE.Box3()];
    for (let index = 0; index < vertices.count; index += 1) {
      const point = new THREE.Vector3().fromBufferAttribute(vertices, index)
        .applyMatrix4(meshes[0].matrixWorld);
      boxes[point.x < 0 ? 0 : 1].expandByPoint(point);
    }
    expect(boxes[0].min.toArray()).toEqual([-5.5, 2.5, 1.5]);
    expect(boxes[0].max.toArray()).toEqual([-4.5, 3.5, 2.5]);
    expect(boxes[1].min.y).toBeCloseTo(2.95);
    expect(boxes[1].max.y).toBeCloseTo(3.05);
    expect(parent.children).toEqual([stitches]);
    prepared.dispose();
  });

  it('separates print that is biased by a constant only, by less than thin card', () => {
    // PackCAD fits a package into three units; 0.1 mm card on an A4 sheet is 0.001 of one.
    const scene = new THREE.Scene();
    const geometry = new THREE.PlaneGeometry(3, 3);
    const board = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
    const print = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
      transparent: true,
      polygonOffset: true,
      polygonOffsetFactor: 0,
      polygonOffsetUnits: -1,
    }));
    board.name = 'board';
    print.name = 'print';
    scene.add(board, print);

    const prepared = prepareSceneForPathTracing(scene);
    const height = (name: string): number => (prepared.scene.getObjectByName(name) as THREE.Mesh)
      .geometry.getAttribute('position').getZ(0);
    expect(height('board')).toBe(0);
    // Farther than the tracer's own step past a surface, which is 2.5e-4 here.
    expect(height('print')).toBeGreaterThan(2.5e-4);
    expect(height('print')).toBeLessThan(0.001);

    prepared.dispose();
    geometry.dispose();
    board.material.dispose();
    print.material.dispose();
  });

  it('separates back-side print in the opposite normal direction', () => {
    const scene = new THREE.Scene();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0,
      10, 0, 0,
      0, 10, 0,
    ], 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute([
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
    ], 3));
    const printMaterial = new THREE.MeshStandardMaterial({
      side: THREE.BackSide,
      transparent: true,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const print = new THREE.Mesh(geometry, printMaterial);
    print.name = 'back print';
    scene.add(print);

    const prepared = prepareSceneForPathTracing(scene);
    const preparedPrint = prepared.scene.getObjectByName(print.name) as THREE.Mesh;
    expect(preparedPrint.geometry.getAttribute('position').getZ(0)).toBeLessThan(-0.001);
    expect((preparedPrint.material as THREE.Material).side).toBe(THREE.DoubleSide);

    prepared.dispose();
    geometry.dispose();
    printMaterial.dispose();
  });

  it('preserves back-side selection for raster preview preparation', () => {
    const scene = new THREE.Scene();
    const geometry = new THREE.PlaneGeometry(1, 1);
    const material = new THREE.MeshStandardMaterial({ side: THREE.BackSide });
    const mesh = new THREE.Mesh(geometry, material);
    scene.add(mesh);

    const prepared = prepareSceneForPathTracing(scene, {
      preserveMaterialSides: true,
    });
    const preparedMesh = prepared.scene.children[0] as THREE.Mesh;
    expect((preparedMesh.material as THREE.Material).side).toBe(THREE.BackSide);

    prepared.dispose();
    geometry.dispose();
    material.dispose();
  });

  it('removes mesh-based fat-line helpers before material conversion', () => {
    const scene = new THREE.Scene();
    const geometry = new THREE.PlaneGeometry(100, 100);
    const material = new THREE.MeshBasicMaterial();
    material.type = 'LineMaterial';
    const fatLineHelper = new THREE.Mesh(geometry, material);
    scene.add(fatLineHelper);

    const prepared = prepareSceneForPathTracing(scene);
    expect(prepared.scene.children[0]?.visible).toBe(false);

    prepared.dispose();
    geometry.dispose();
    material.dispose();
  });

  it('splits indexed vertices at path-traced material boundaries', () => {
    const scene = new THREE.Scene();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0,
      1, 0, 0,
      0, 1, 0,
      1, 1, 0,
    ], 3));
    geometry.setIndex([0, 1, 2, 2, 1, 3]);
    geometry.addGroup(0, 3, 0);
    geometry.addGroup(3, 3, 1);
    const mesh = new THREE.Mesh(geometry, [
      new THREE.MeshStandardMaterial({ color: 0xff0000 }),
      new THREE.MeshStandardMaterial({ color: 0x0000ff }),
    ]);
    mesh.name = 'grouped mesh';
    scene.add(mesh);

    const prepared = prepareSceneForPathTracing(scene);
    expect(prepared.scene.getObjectByName(mesh.name)).toBeUndefined();
    const redPrimitive = prepared.scene.getObjectByName(
      `${mesh.name} [material 0]`,
    ) as THREE.Mesh;
    const bluePrimitive = prepared.scene.getObjectByName(
      `${mesh.name} [material 1]`,
    ) as THREE.Mesh;
    expect(redPrimitive.geometry.index).toBeNull();
    expect(bluePrimitive.geometry.index).toBeNull();
    expect(redPrimitive.geometry.getAttribute('position').count).toBe(3);
    expect(bluePrimitive.geometry.getAttribute('position').count).toBe(3);
    expect(redPrimitive.material).toBe(mesh.material[0]);
    expect(bluePrimitive.material).toBe(mesh.material[1]);

    prepared.dispose();
    geometry.dispose();
    for (const material of mesh.material) material.dispose();
  });
});

describe('solidTraceBackground', () => {
  it.each(['#ffffff', '#fefefe', '#7cc1ee', '#000000'])('initializes every texel for %s', hex => {
    const color = new THREE.Color(hex);
    const map = solidTraceBackground(color);
    try {
      const pixel = [...color.toArray(), 1];
      expect(map.image.data).toEqual(new Float32Array([...pixel, ...pixel]));
      expect(map.mapping).toBe(THREE.EquirectangularReflectionMapping);
      expect(map.colorSpace).toBe(THREE.LinearSRGBColorSpace);
      expect(map.version).toBeGreaterThan(0);
    } finally {
      map.dispose();
    }
  });
});

describe('prepareStudioScene', () => {
  it('applies shared preview and still settings, including the floor', () => {
    const scene = new THREE.Scene();
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshStandardMaterial();
    scene.add(new THREE.Mesh(geometry, material));

    const studio = prepareStudioScene(scene, 4 / 3, {
      backgroundColor: '#112233',
      floorColor: '#abcdef',
      floorVisible: false,
      fov: 25,
      keyIntensity: 6,
    });

    const floor = scene.getObjectByName('Atelier studio sweep') as THREE.Mesh;
    const key = scene.getObjectByName('Atelier studio key') as THREE.RectAreaLight;
    expect(floor.visible).toBe(false);
    expect((floor.material as THREE.MeshStandardMaterial).color.getHexString()).toBe('abcdef');
    expect((scene.background as THREE.Color).getHexString()).toBe('112233');
    expect(key.intensity).toBe(6);
    const keyAzimuth = THREE.MathUtils.radToDeg(Math.atan2(
      key.position.x - studio.target.x,
      key.position.z - studio.target.z,
    ));
    expect(keyAzimuth).toBeCloseTo(-85, 5);
    expect((studio.camera as THREE.PerspectiveCamera).fov).toBe(25);
    const modelRadius = Math.sqrt(3) / 2;
    const expectedDistance = modelRadius * 1.05
      / Math.sin(THREE.MathUtils.degToRad(25) / 2);
    expect(studio.camera.position.distanceTo(studio.target)).toBeCloseTo(
      expectedDistance,
      5,
    );
    floor.geometry.computeBoundingBox();
    expect(floor.geometry.boundingBox?.max.y).toBeGreaterThan(modelRadius * 30);
    expect(floor.geometry.boundingBox?.min.z).toBeLessThan(-modelRadius * 20);

    studio.update({ floorVisible: true, keyIntensity: 2 });
    expect(floor.visible).toBe(true);
    expect(key.intensity).toBe(2);

    studio.dispose();
    geometry.dispose();
    material.dispose();
  });
});
