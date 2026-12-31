export interface DeviceTraits {
  cores?: number | null
  deviceMemory?: number | null
  renderer?: string | null
}

/** Limits for transient previews and concurrent background jobs. These
 * never change the solver, the document, or the resolution of an export. */
export function interactiveBudget(traits: DeviceTraits = {}) {
  const { cores, deviceMemory, renderer } = traits
  const software = /swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render/i.test(renderer ?? '')
  const limited = (cores != null && cores > 0 && cores <= 2) ||
    (deviceMemory != null && deviceMemory > 0 && deviceMemory <= 4)
  const threads = cores && Number.isFinite(cores) && cores > 0 ? Math.floor(cores) : 4
  return {
    software,
    // Leave the browser a core for input and compositing where possible.
    maxWorkers: Math.max(1, Math.min(threads - 1, software || limited ? 2 : 8)),
    previewPixels: software ? 180_000 : limited ? 750_000 : 2_000_000,
  }
}

export function previewScale(width: number, height: number, pixels: number) {
  if (width <= 0 || height <= 0 || !(pixels > 0)) return 1
  return Math.min(1, Math.sqrt(pixels / (width * height)))
}
