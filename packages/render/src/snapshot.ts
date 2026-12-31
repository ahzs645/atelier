import * as THREE from 'three';
import type { StillRenderSource } from './still';

/** A studio job owns copies. Transferring live GPU attributes would detach the editor's buffers. */
type Attribute = {
  array: THREE.TypedArray;
  itemSize: number;
  normalized: boolean;
};
type Geometry = {
  attributes: Record<string, Attribute>;
  index?: Attribute;
  groups: THREE.BufferGeometry['groups'];
  drawRange: THREE.BufferGeometry['drawRange'];
};
type Pixels = ImageBitmap | { data: THREE.TypedArray; width: number; height: number };
type Item = {
  name: string;
  matrix: number[];
  geometry: string;
  materials: string | string[];
  layers: number;
};

export interface StudioSnapshot {
  camera: ReturnType<THREE.Camera['toJSON']>;
  meshes: Item[];
  geometries: Record<string, Geometry>;
  materials: THREE.MaterialJSON[];
  textures: THREE.TextureJSON[];
  images: Record<string, Pixels>;
}

export class UnsupportedSnapshot extends Error {}

function copyAttribute(attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, transfers: Transferable[]): Attribute {
  if ('isInterleavedBufferAttribute' in attr || 'isFloat16BufferAttribute' in attr) {
    throw new UnsupportedSnapshot('The worker requires non-interleaved vertex attributes.');
  }
  const array = attr.array.slice();
  transfers.push(array.buffer);
  return { array, itemSize: attr.itemSize, normalized: attr.normalized };
}

async function capturePixels(value: unknown): Promise<Pixels> {
  if (!value || typeof value !== 'object') throw new UnsupportedSnapshot('A texture is not ready.');
  if ('data' in value && 'width' in value && 'height' in value && ArrayBuffer.isView(value.data)) {
    return {
      data: (value.data as THREE.TypedArray).slice(),
      width: Number(value.width),
      height: Number(value.height),
    };
  }
  if (typeof createImageBitmap === 'undefined') throw new UnsupportedSnapshot('Image bitmaps are unavailable.');
  try {
    return await createImageBitmap(value as ImageBitmapSource);
  } catch {
    throw new UnsupportedSnapshot('The browser could not copy a studio texture.');
  }
}

export function closeBitmaps(images: Record<string, Pixels>): void {
  for (const image of Object.values(images)) if ('close' in image) image.close();
}

/** Capture only static, visible triangle meshes. Toolkit lights are rebuilt in the worker. */
export async function snapshotStudio(
  source: StillRenderSource,
  signal?: AbortSignal,
): Promise<{ snapshot: StudioSnapshot; transfer: Transferable[] }> {
  const meta: NonNullable<Parameters<THREE.Material['toJSON']>[0]> = {
    geometries: {}, materials: {}, textures: {}, images: {}, shapes: {}, skeletons: {}, animations: {}, nodes: {},
  };
  const geometries: StudioSnapshot['geometries'] = {};
  const meshes: Item[] = [];
  const transfer: Transferable[] = [];
  const originals = new Map<string, unknown>();
  const images: Record<string, Pixels> = {};
  const captureMaterial = (material: THREE.Material): string => {
    if (meta.materials[material.uuid]) return material.uuid;
    if (!(material instanceof THREE.MeshStandardMaterial || material instanceof THREE.MeshBasicMaterial
        || material instanceof THREE.MeshPhongMaterial || material instanceof THREE.MeshLambertMaterial)) {
      throw new UnsupportedSnapshot('Unsupported studio material: ' + material.type);
    }
    // A pre-populated image table prevents THREE from synchronously PNG-encoding
    // the source canvases. Textures retain all transforms, wrapping and color space.
    for (const map of Object.values(material)) {
      if (!(map instanceof THREE.Texture)) continue;
      if (map.isRenderTargetTexture || 'isCubeTexture' in map || 'isCompressedTexture' in map) {
        throw new UnsupportedSnapshot('The material uses a GPU-only or compressed texture.');
      }
      const id = map.source.uuid;
      originals.set(id, map.image);
      meta.images[id] = { uuid: id, url: '' };
    }
    meta.materials[material.uuid] = material.toJSON(meta);
    return material.uuid;
  };
  source.scene.updateMatrixWorld(true);
  source.scene.traverseVisible((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    const geometry: THREE.BufferGeometry = node.geometry;
    if (node instanceof THREE.InstancedMesh || node instanceof THREE.SkinnedMesh || node.morphTargetInfluences
        || node instanceof THREE.BatchedMesh) {
      throw new UnsupportedSnapshot('Dynamic meshes require the local renderer.');
    }
    if (!geometries[geometry.uuid]) {
      const attributes: Geometry['attributes'] = {};
      for (const [key, attr] of Object.entries(geometry.attributes)) {
        attributes[key] = copyAttribute(attr, transfer);
      }
      geometries[geometry.uuid] = {
        attributes, index: geometry.index ? copyAttribute(geometry.index, transfer) : undefined,
        groups: geometry.groups.map(group => ({ ...group })), drawRange: { ...geometry.drawRange },
      };
    }
    const materials = Array.isArray(node.material)
      ? node.material.map(captureMaterial) : captureMaterial(node.material);
    meshes.push({ name: node.name, geometry: geometry.uuid, materials, matrix: node.matrixWorld.toArray(), layers: node.layers.mask });
  });
  const camera = source.camera.clone().toJSON();
  try {
    for (const [id, original] of originals) {
      signal?.throwIfAborted();
      const data = await capturePixels(original);
      images[id] = data;
      transfer.push('data' in data ? data.data.buffer : data);
    }
    signal?.throwIfAborted();
    const snapshot = { camera, meshes, geometries, images,
      materials: Object.values(meta.materials), textures: Object.values(meta.textures) };
    return { snapshot, transfer };
  } catch (error) {
    closeBitmaps(images);
    throw error;
  }
}

export function restoreStudio(snapshot: StudioSnapshot): StillRenderSource & { dispose: () => void } {
  const loader = new THREE.ObjectLoader();
  const sources: Record<string, THREE.TextureSource<unknown>> = {};
  for (const [id, image] of Object.entries(snapshot.images)) {
    if ('data' in image) {
      sources[id] = new THREE.TextureSource(image);
    } else {
      // Texture.flipY has no effect on ImageBitmap uploads. An intermediate
      // canvas lets WebGL apply the original orientation and alpha settings.
      const canvas = new OffscreenCanvas(image.width, image.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Could not initialize the worker texture canvas.');
      ctx.drawImage(image, 0, 0);
      sources[id] = new THREE.TextureSource(canvas);
    }
  }
  const textures = loader.parseTextures(snapshot.textures, sources);
  const materialLoader = new THREE.MaterialLoader().setTextures(textures);
  const materials: Record<string, THREE.Material> = {};
  for (const record of snapshot.materials) materials[record.uuid] = materialLoader.parse(record);
  const geometries: Record<string, THREE.BufferGeometry> = {};
  const makeAttribute = (a: Attribute) => new THREE.BufferAttribute(a.array, a.itemSize, a.normalized);
  for (const [id, data] of Object.entries(snapshot.geometries)) {
    const geometry = new THREE.BufferGeometry();
    for (const [key, attr] of Object.entries(data.attributes)) geometry.setAttribute(key, makeAttribute(attr));
    if (data.index) geometry.setIndex(makeAttribute(data.index));
    geometry.groups = data.groups;
    geometry.drawRange = data.drawRange;
    geometries[id] = geometry;
  }
  const scene = new THREE.Scene();
  for (const item of snapshot.meshes) {
    const material = Array.isArray(item.materials)
      ? item.materials.map(id => materials[id]) : materials[item.materials];
    const mesh = new THREE.Mesh(geometries[item.geometry], material);
    mesh.name = item.name;
    mesh.layers.mask = item.layers;
    mesh.matrix.fromArray(item.matrix);
    mesh.matrixAutoUpdate = false;
    scene.add(mesh);
  }
  const camera = loader.parse(snapshot.camera) as THREE.Camera;
  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);
  return { scene, camera, dispose() {
    for (const geo of Object.values(geometries)) geo.dispose();
    for (const material of Object.values(materials)) material.dispose();
    for (const texture of Object.values(textures)) texture.dispose();
    scene.clear();
  } };
}
