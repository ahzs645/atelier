/**
 * Composite black shadow coverage behind straight-alpha sRGB pixels, then
 * optionally place the result on an exact display-space color. The shadow
 * pass never replaces the path-traced package or its antialiased edges.
 */
export function compositeStudio(
  image: ImageData,
  shadow?: ImageData,
  backdrop?: readonly [number, number, number],
): ImageData {
  if (shadow && (shadow.width !== image.width || shadow.height !== image.height)) {
    throw new RangeError('Shadow and product dimensions must match.');
  }
  const { data } = image;
  const mask = shadow?.data;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 255) continue;
    const coverage = data[i + 3] / 255;
    const opacity = coverage + (1 - coverage) * ((mask?.[i + 3] ?? 0) / 255);
    const factor = backdrop ? coverage : opacity ? coverage / opacity : 0;
    for (let component = 0; component < 3; component++) {
      data[i + component] = data[i + component] * factor + (backdrop?.[component] ?? 0) * (1 - opacity);
    }
    data[i + 3] = backdrop ? 255 : 255 * opacity;
  }
  return image;
}
