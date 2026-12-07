/// <reference types="@webgpu/types" />

const devices = new Map<string, Promise<GPUDevice | null>>();
let unavailableReason: string | null = null;

function environmentReason(): string | null {
  if (typeof navigator === "undefined") {
    return "WebGPU is not available outside a browser environment.";
  }
  if (!("gpu" in navigator) || !navigator.gpu) {
    return "WebGPU is not supported by this browser.";
  }
  return null;
}

export function isWebGPUAvailable(): boolean {
  return environmentReason() === null;
}

function missingFeature(
  supported: GPUSupportedFeatures,
  required: readonly string[],
): string | null {
  for (const name of required) {
    if (!supported.has(name as GPUFeatureName)) return name;
  }
  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function acquireDevice(
  required: readonly string[],
  requiredLimits: Record<string, number>,
): Promise<GPUDevice | null> {
  const reason = environmentReason();
  if (reason) {
    unavailableReason = reason;
    return null;
  }
  try {
    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: "high-performance",
    });
    if (!adapter) {
      unavailableReason = "No suitable WebGPU adapter was found.";
      return null;
    }
    const missing = missingFeature(adapter.features, required);
    if (missing) {
      unavailableReason =
        `Required WebGPU feature "${missing}" is unavailable.`;
      return null;
    }
    for (const [limit, value] of Object.entries(requiredLimits)) {
      if (!Number.isSafeInteger(value) || value <= 0 || !(limit in adapter.limits)) {
        unavailableReason = `Invalid required WebGPU limit "${limit}".`;
        return null;
      }
      const supported = adapter.limits[limit as keyof GPUSupportedLimits];
      const meets = typeof supported === "number" &&
        (limit.startsWith("min") ? supported <= value : supported >= value);
      if (!meets) {
        unavailableReason = `WebGPU limit "${limit}" is ${supported}, requested ${value}.`;
        return null;
      }
    }
    return await adapter.requestDevice({
      requiredFeatures: required as readonly GPUFeatureName[],
      requiredLimits,
    });
  } catch (error: unknown) {
    unavailableReason = `WebGPU device request failed: ${errorMessage(error)}`;
    return null;
  }
}

/**
 * Acquire and cache a WebGPU device. Missing support, adapters, or requested
 * features are recoverable and return null; call webgpuUnavailableReason().
 */
export async function requestDevice(
  opts: { required?: string[]; requiredLimits?: Record<string, number> } = {},
): Promise<GPUDevice | null> {
  const required = [...new Set(opts.required ?? [])].sort();
  const limits = Object.entries(opts.requiredLimits ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const key = JSON.stringify([required, limits]);
  let pending = devices.get(key);
  if (!pending) {
    pending = acquireDevice(required, Object.fromEntries(limits)).then(device => {
      if (!device) devices.delete(key);
      else void device.lost.then(info => {
        devices.delete(key);
        unavailableReason = info.message || `WebGPU device lost (${info.reason}).`;
      });
      return device;
    });
    devices.set(key, pending);
  }
  const device = await pending;
  if (device) unavailableReason = null;
  return device;
}

export function webgpuUnavailableReason(): string | null {
  return environmentReason() ?? unavailableReason;
}

