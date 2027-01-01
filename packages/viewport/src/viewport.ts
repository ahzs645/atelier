import * as THREE from 'three';
import { CameraRig, cameraRigInternal } from './camera';
import type { Projection } from './camera';
import { GizmoService, gizmoServiceInternal } from './gizmo';
import { LightingRig } from './lighting';
import { OverlayLayer, overlayLayerInternal } from './overlay';
import { PickService } from './picking';
import { PostFX, postFxInternal } from './post';
import type { AoPassFactory } from './post';

export interface ViewportOptions {
  container: HTMLElement;
  projection?: Projection;
  preserveDrawingBuffer?: boolean;
  antialias?: boolean;
  postProcessing?: boolean;
  /** Supply a custom AO pass (for example N8AO). Omit for the built-in GTAO. */
  aoPassFactory?: AoPassFactory;
  /** Renderer construction boundary for hosts that provide a compatible WebGL renderer. */
  rendererFactory?: (
    parameters: THREE.WebGLRendererParameters,
  ) => THREE.WebGLRenderer;
}

/** Pure reference counter used by Viewport's continuous-render leases. */
export class RenderLeaseCounter {
  private count = 0;
  private disposed = false;
  private readonly onFirstAcquire: () => void;

  // Explicit field assignment rather than a constructor parameter property:
  // the packages are consumed as TypeScript source, so a consumer compiling
  // with `erasableSyntaxOnly` (LeatherCad) would reject the shorthand.
  constructor(onFirstAcquire: () => void = () => {}) {
    this.onFirstAcquire = onFirstAcquire;
  }

  get size(): number {
    return this.count;
  }

  acquire(): () => void {
    if (this.disposed) return () => {};
    this.count += 1;
    if (this.count === 1) this.onFirstAcquire();
    let released = false;
    return () => {
      if (released || this.disposed) return;
      released = true;
      this.count = Math.max(0, this.count - 1);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.count = 0;
  }
}

/** Frames of one size, whatever size the pane has: for a film or a large still. */
export interface FixedFrames {
  readonly canvas: HTMLCanvasElement;
  /** Draws now, so the canvas can be read in the same task. */
  render(): void;
  /** Gives the canvas back to the pane. */
  end(): void;
}

/** Facade wiring the independently disposable viewport subsystems. */
export class Viewport {
  readonly scene: THREE.Scene;
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: CameraRig;
  readonly lighting: LightingRig;
  readonly post: PostFX;
  readonly picking: PickService;
  readonly overlays: OverlayLayer;
  readonly gizmos: GizmoService;

  /** Maximum backing pixels for post-processing during camera motion.
   * The final stationary frame and explicit captures always use the full pipeline. */
  motionPostPixels = Infinity;

  private readonly container: HTMLElement;
  private readonly view: Window | null;
  private projection: Projection;
  private frame: number | null = null;
  private active = true;
  private size?: { width: number; height: number; pixelRatio: number };
  private dirty = true;
  private disposed = false;
  private fixed: { width: number; height: number } | null = null;
  private readonly renderLeases = new RenderLeaseCounter(() => this.invalidate());

  constructor(options: ViewportOptions) {
    this.container = options.container;
    this.view = this.container.ownerDocument.defaultView;
    this.projection = options.projection ?? '3d';
    this.scene = new THREE.Scene();
    const rendererParameters: THREE.WebGLRendererParameters = {
      antialias: options.antialias ?? true,
      preserveDrawingBuffer: options.preserveDrawingBuffer ?? false,
      powerPreference: 'high-performance',
    };
    this.renderer = options.rendererFactory
      ? options.rendererFactory(rendererParameters)
      : new THREE.WebGLRenderer(rendererParameters);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.container.appendChild(this.renderer.domElement);

    this.camera = new CameraRig(
      this.renderer.domElement,
      { projection: this.projection },
      () => this.invalidate(),
    );
    this.lighting = new LightingRig(
      this.scene,
      this.renderer,
      () => this.invalidate(),
    );
    this.post = new PostFX(
      this.renderer,
      this.scene,
      () => this.camera.camera,
      () => this.invalidate(),
      () => this.camera.controls.target,
      options.aoPassFactory ?? null,
    );
    this.picking = new PickService(
      () => this.camera.camera,
      this.renderer.domElement,
    );
    this.overlays = new OverlayLayer(
      this.scene,
      this.renderer.domElement,
      () => this.invalidate(),
    );
    this.gizmos = new GizmoService(
      this.scene,
      this.camera.camera,
      this.renderer.domElement,
      this.camera.controls,
      () => this.invalidate(),
    );
    this.lighting.setBackground('#dfe3e8');
    this.resize();
    if (options.postProcessing ?? true) this.post.setEnabled(true);
    this.view?.addEventListener('resize', this.handleWindowResize);
    this.invalidate();
  }

  setProjection(projection: Projection): void {
    if (projection === this.projection) return;
    this.projection = projection;
    this.camera[cameraRigInternal].setProjection(projection);
    this.gizmos[gizmoServiceInternal].setCamera(this.camera.camera);
    this.resize();
    this.invalidate();
  }

  /** Pause scheduled paints only. Explicit image and movie captures still
   * render synchronously, even if the editor is showing a different pane. */
  setActive(active: boolean): void {
    if (this.disposed || active === this.active) return;
    this.active = active;
    if (!active) {
      if (this.frame !== null) this.view?.cancelAnimationFrame(this.frame);
      this.frame = null;
    } else {
      this.resize();
      this.invalidate();
    }
  }

  invalidate(): void {
    if (this.disposed) return;
    this.dirty = true;
    if (!this.active || this.frame !== null || this.fixed) return;
    if (this.view) {
      this.frame = this.view.requestAnimationFrame(this.renderFrame);
    }
  }

  /** Hold the render loop open until the returned idempotent release is called. */
  acquireRenderLease(reason?: string): () => void {
    void reason;
    return this.renderLeases.acquire();
  }

  get renderLeaseCount(): number {
    return this.renderLeases.size;
  }

  resize(): void {
    if (this.disposed) return;
    const measuredWidth = this.fixed?.width ?? this.container.clientWidth;
    const measuredHeight = this.fixed?.height ?? this.container.clientHeight;
    // A collapsed pane has no aspect to fit. Keep its last usable view.
    if (this.size && (!measuredWidth || !measuredHeight)) return;
    const width = Math.max(1, measuredWidth);
    const height = Math.max(1, measuredHeight);
    const pixelRatio = this.fixed ? 1 : Math.min(this.view?.devicePixelRatio ?? 1, 2);
    // The window and a pane observer can report the same layout. Three
    // resets the drawing buffer even on an unchanged setPixelRatio or setSize.
    if (this.size?.width === width && this.size.height === height && this.size.pixelRatio === pixelRatio) return;
    if (this.size?.pixelRatio !== pixelRatio) this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(width, height, false);
    this.camera[cameraRigInternal].resize(width, height);
    this.post[postFxInternal].resize(width, height);
    this.overlays[overlayLayerInternal].resize(
      Math.max(1, Math.round(width * pixelRatio)),
      Math.max(1, Math.round(height * pixelRatio)),
    );
    this.size = { width, height, pixelRatio };
    this.invalidate();
  }

  captureImage(mime = 'image/png'): string {
    if (!this.active) this.resize();
    this.render();
    this.dirty = false;
    return this.renderer.domElement.toDataURL(mime);
  }

  /**
   * Hold the canvas at a size in pixels and draw only when asked. Until `end` the
   * pane neither redraws by itself nor follows its container, and the camera is the caller's.
   */
  fixFrames(width: number, height: number): FixedFrames {
    if (this.fixed) throw new Error('The viewport already draws frames of a fixed size');
    const held = { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
    this.fixed = held;
    this.resize();
    return {
      canvas: this.renderer.domElement,
      render: () => {
        if (!this.disposed && this.fixed === held) this.render();
      },
      end: () => {
        if (this.fixed !== held) return;
        this.fixed = null;
        this.resize();
        this.invalidate();
      },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.view && this.frame !== null) this.view.cancelAnimationFrame(this.frame);
    this.frame = null;
    this.renderLeases.dispose();
    this.view?.removeEventListener('resize', this.handleWindowResize);
    this.gizmos.dispose();
    this.picking.dispose();
    this.overlays.dispose();
    this.post.dispose();
    this.lighting.dispose();
    this.camera.dispose();
    this.disposeSceneResources();
    this.renderer.dispose();
    if (this.renderer.domElement.parentElement === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }

  private render(moving = false): void {
    const canvas = this.renderer.domElement;
    const fast = moving && canvas.width * canvas.height > this.motionPostPixels;
    if (fast || !this.post[postFxInternal].render()) {
      this.renderer.render(this.scene, this.camera.camera);
    }
  }

  private disposeSceneResources(): void {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    const textures = new Set<THREE.Texture>();
    const collectTexture = (value: unknown): void => {
      if (value instanceof THREE.Texture) textures.add(value);
    };
    collectTexture(this.scene.background);
    collectTexture(this.scene.environment);
    this.scene.traverse((object) => {
      const renderable = object as THREE.Object3D & {
        geometry?: unknown;
        material?: unknown;
      };
      if (renderable.geometry instanceof THREE.BufferGeometry) {
        geometries.add(renderable.geometry);
      }
      const values = Array.isArray(renderable.material)
        ? renderable.material
        : [renderable.material];
      for (const value of values) {
        if (!(value instanceof THREE.Material)) continue;
        materials.add(value);
        for (const property of Object.values(value)) collectTexture(property);
      }
      if (object instanceof THREE.SkinnedMesh) object.skeleton.dispose();
    });
    for (const texture of textures) texture.dispose();
    for (const material of materials) material.dispose();
    for (const geometry of geometries) geometry.dispose();
    this.scene.clear();
  }

  private readonly renderFrame = (): void => {
    this.frame = null;
    if (this.disposed || !this.active || this.fixed) return;
    const wasDirty = this.dirty;
    this.dirty = false;
    const controlsChanged = this.camera[cameraRigInternal].update();
    const leased = this.renderLeaseCount > 0;
    // The first stationary update following motion is dirty, so it restores
    // post-processing even when the final camera pose is already exact.
    if (wasDirty || controlsChanged || this.dirty || leased) this.render(controlsChanged);
    if (controlsChanged || this.renderLeaseCount > 0) this.invalidate();
  };

  private readonly handleWindowResize = (): void => {
    if (this.active && !this.fixed) this.resize();
  };
}
