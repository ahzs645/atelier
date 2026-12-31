declare module 'gifenc' {
  type Format = 'rgb565' | 'rgba4444';
  type Palette = number[][];
  export function quantize(data: Uint8ClampedArray, colors: number, options: {
    format: Format; oneBitAlpha: boolean;
  }): Palette;
  export function applyPalette(data: Uint8ClampedArray, palette: Palette, format: Format): Uint8Array;
  export function GIFEncoder(): {
    writeFrame(indices: Uint8Array, width: number, height: number, options: {
      palette: Palette; transparent: boolean; transparentIndex: number;
      delay: number; dispose: number; repeat: number;
    }): void;
    finish(): void;
    bytesView(): Uint8Array<ArrayBuffer>;
  };
}
