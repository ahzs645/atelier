export const aspectValues = {
  "4:3": 4 / 3,
  "1:1": 1,
  "16:9": 16 / 9,
  "9:16": 9 / 16,
  "3:2": 3 / 2,
};

export type AspectRatio = keyof typeof aspectValues | "Custom";
export type Dimensions = { width: number; height: number };

const clamp = (value: number): number => Math.min(4096, Math.max(16, Number.isFinite(value) ? Math.round(value) : 16));

/** Preserve the requested ratio even if the computed side reaches a limit. */
export function fitRenderSize(
  requested: Dimensions,
  aspect: AspectRatio,
  edited: keyof Dimensions,
): Dimensions {
  const width = clamp(requested.width);
  const height = clamp(requested.height);
  if (aspect === "Custom") return { width, height };
  const ratio = aspectValues[aspect];
  const other = edited === "width" ? width / ratio : height * ratio;
  const limited = clamp(other);
  if (edited === "width") {
    return {
      width: limited === Math.round(other) ? width : clamp(limited * ratio),
      height: limited,
    };
  }
  return {
    width: limited,
    height: limited === Math.round(other) ? height : clamp(limited / ratio),
  };
}

export const studioPresets = {
  screenshot: { label: 'Screenshot', method: 'screenshot', samples: 1, bounces: 1, denoise: false },
  test: { label: 'Test', method: 'path-trace', samples: 40, bounces: 3, denoise: true },
  standard: { label: 'Standard', method: 'path-trace', samples: 150, bounces: 3, denoise: true },
  high: { label: 'High', method: 'path-trace', samples: 500, bounces: 3, denoise: true },
} as const;
export type StudioPreset = keyof typeof studioPresets;
