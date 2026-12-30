import { describe, expect, it } from "vitest";
import { applyHomography, homographyFromQuads } from "./homography";
import type { Homography } from "./homography";
import { separateObject, separateStrokes, warpImage } from "./raster";
import type { RgbaImage, SeparateOptions } from "./raster";
import { traceOutlines, traceStrokes } from "./tracePicture";
import type { TracedPath } from "./tracePicture";
import { arcPoints, bagPanel, camera, compare, leather, penStroke, renderScene, roundedRectangle, wood } from "./traceScene.testkit";
import type { Colour, Scene } from "./traceScene.testkit";
import type { Polyline, Vec2 } from "./vec2";

// Every picture is drawn by the test, so the true shape is known. All sizes are in
// millimetres; a photo pixel is about a quarter of one, three times coarser than a
// phone gives over a sheet of A4.
const VIEW = { width: 260, height: 195 };
const PIXEL = 0.25;
const PHOTO = { width: 1040, height: 780 };

/** The photo laid flat, `PIXEL` millimetres to a pixel. */
function flat(photo: RgbaImage, toPhoto: Homography): RgbaImage {
  const corners: Vec2[] = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 700 }, { x: 0, y: 700 }];
  const seen = corners.map((p) => applyHomography(toPhoto, { x: p.x * PIXEL, y: p.y * PIXEL }));
  return warpImage(photo, homographyFromQuads(corners, seen)!, VIEW.width / PIXEL, VIEW.height / PIXEL);
}

const aim = { x: VIEW.width / 2, y: VIEW.height / 2 };
const straightDown = camera({ aim, pixelsPerMm: 4, ...PHOTO });
const tilted = camera({ aim, tiltXDeg: 24, tiltYDeg: -13, turnDeg: 7, pixelsPerMm: 3.4, ...PHOTO });
const falling = (x: number, y: number): number => 1.02 - 0.0016 * x - 0.0011 * y;

const panel = roundedRectangle(60, 50, 110, 80, 8);
const opening = arcPoints(100, 90, 6, 0, 359.99);
const TAN: Colour = [150, 98, 52];
const PAPER: Colour = [232, 230, 224];
const rough = { noise: 4, blur: 1.2, light: falling };

const photoOf = (change: Partial<Scene>): Scene => ({
  ...PHOTO,
  toPhoto: straightDown,
  ground: PAPER,
  shapes: [{ loops: [panel, opening], colour: leather(TAN) }],
  ...change,
});

function outlinesOf(scene: Scene, options: SeparateOptions = {}, tolerance = 0.3) {
  const picture = flat(renderScene(scene), scene.toPhoto);
  const parted = separateObject(picture, options);
  const traced = traceOutlines(parted.field, {
    level: 0.5, unitsPerPixel: PIXEL, tolerance, minSize: 3, minLength: 1, holes: true, edges: picture, blur: parted.blur,
  });
  return { ...parted, ...traced };
}

const kinds = (path: TracedPath): string => (path.circle ? "circle" : path.pieces.map((piece) => piece.kind[0]).sort().join(""));

describe("the outline of an object in a photo", () => {
  for (const [name, change, limit] of [
    ["straight down", {}, 0.06],
    ["with noise, blur and falling light", rough, 0.06],
    ["the same, tilted by 27 degrees", { ...rough, toPhoto: tilted }, 0.08],
  ] as Array<[string, Partial<Scene>, number]>) {
    it(`a rounded rectangle with a hole, ${name}: within ${limit} mm`, { timeout: 30000 }, () => {
      const { paths } = outlinesOf(photoOf(change));
      expect(paths.map(kinds)).toEqual(["aaaallll", "circle"]);
      expect(paths.map((path) => path.hole)).toEqual([false, true]);
      expect(paths[0].maxError).toBeLessThan(0.3 * 1.1);
      expect(compare(paths[0], panel).worst).toBeLessThan(limit);
      expect(compare(paths[1], opening).worst).toBeLessThan(limit);
    });
  }

  it("on a loudly grained board: right to half a millimetre, but in more pieces than it has", { timeout: 30000 }, () => {
    // Dark grain that ends on the edge moves it by a pixel or two here and there, so
    // the straight sides come out in several lines unless the tolerance is looser than that.
    const { paths, signal } = outlinesOf(photoOf({ ...rough, toPhoto: tilted, ground: wood([196, 160, 116], 0.8) }), {}, 0.4);
    expect(signal).toBe("colour");
    expect(paths).toHaveLength(2);
    expect(paths[0].pieces.length).toBeLessThanOrEqual(14);
    expect(compare(paths[0], panel).worst).toBeLessThan(0.5);
    expect(compare(paths[1], opening).worst).toBeLessThan(0.4);
  });

  it("a curved bag panel, tilted, in few pieces: within the tolerance", { timeout: 30000 }, () => {
    const outline = bagPanel(35, 22);
    const { paths } = outlinesOf(photoOf({ ...rough, toPhoto: tilted, shapes: [{ loops: [outline], colour: leather(TAN) }] }));
    expect(paths).toHaveLength(1);
    expect(paths[0].pieces.length).toBeLessThanOrEqual(12);
    // The two top corners are sharp and stay so.
    for (const corner of [{ x: 45, y: 22 }, { x: 215, y: 22 }]) {
      const [near] = paths[0].pieces.map((piece) => Math.hypot(piece.from.x - corner.x, piece.from.y - corner.y)).sort((a, b) => a - b);
      expect(near).toBeLessThan(0.15);
    }
    expect(compare(paths[0], outline).worst).toBeLessThan(0.3);
  });

  it("leaves the stitches out and keeps the hole", { timeout: 30000 }, () => {
    const thread = Array.from({ length: 24 }, (_v, i) => penStroke([{ x: 70 + i * 3.8, y: 53.5 }, { x: 72.6 + i * 3.8, y: 53.5 }], 0.8, false)).flat();
    const { paths, specks, dark } = outlinesOf(photoOf({
      ...rough,
      shapes: [{ loops: [panel, opening], colour: leather([92, 58, 38]) }, ...thread.map((loop) => ({ loops: [loop], colour: [225, 215, 190] as Colour }))],
    }));
    expect(dark).toBe(true);
    expect(paths.map(kinds)).toEqual(["aaaallll", "circle"]);
    expect(specks).toBeGreaterThanOrEqual(20);
    expect(compare(paths[0], panel).worst).toBeLessThan(0.08);
  });

  it("tells a shadow beside the object from the object by its colour", { timeout: 30000 }, () => {
    const shadow = (x: number, y: number): number =>
      1 - 0.7 * Math.max(0, 1 - Math.hypot(Math.max(67 - x, x - 177, 0), Math.max(59 - y, y - 139, 0)) / 5);
    const found = outlinesOf(photoOf({ ...rough, light: shadow }));
    expect(found.signal).toBe("colour");
    expect(found.paths.map(kinds)).toEqual(["aaaallll", "circle"]);
    expect(compare(found.paths[0], panel).worst).toBeLessThan(0.35);
    // Brightness alone takes the shadow for part of it. A black object on grey leaves nothing else to go by.
    const fooled = outlinesOf(photoOf({ ...rough, light: shadow }), { signal: "brightness" });
    expect(compare(fooled.paths[0], panel).worst).toBeGreaterThan(3);
  });

  it("does not take the soft rim of a photo out of focus for a shadow", { timeout: 30000 }, () => {
    const { signal, paths } = outlinesOf(photoOf({ ...rough, blur: 4 }));
    expect(signal).toBe("brightness");
    expect(compare(paths[0], panel).worst).toBeLessThan(0.3);
  });

  it("finds a light object on a dark one, and says when it runs off the picture", { timeout: 30000 }, () => {
    const off = roundedRectangle(150, 60, 140, 70, 5);
    const { dark, paths } = outlinesOf(photoOf({ ground: [40, 38, 36], shapes: [{ loops: [off], colour: [214, 206, 190] }] }));
    expect(dark).toBe(false);
    expect(paths[0].touchesBorder).toBe(true);
  });
});

describe("the middle of drawn lines", () => {
  const outline: Polyline = [{ x: 60, y: 50 }, { x: 190, y: 50 }, { x: 200, y: 120 }, { x: 130, y: 150 }, { x: 60, y: 130 }];
  const fold: Polyline = [{ x: 60, y: 90 }, { x: 195.7142857, y: 90 }];
  const INK: Colour = [40, 42, 60];
  const trace = (scene: Scene, joinGap = 0) =>
    traceStrokes(separateStrokes(flat(renderScene(scene), scene.toPhoto)).field, {
      level: 0.5, unitsPerPixel: PIXEL, tolerance: 0.3, minSize: 3, minLength: 1, joinGap,
    });
  const inked = (strokes: Polyline[], change: Partial<Scene>): Scene => photoOf({ shapes: strokes.map((loop) => ({ loops: [loop], colour: INK })), ...change });

  for (const [name, change] of [["straight down", {}], ["noise, blur, falling light and tilt", { ...rough, toPhoto: tilted }]] as const) {
    it(`gives one line for a stroke, and ends the fold on the outline: ${name}`, { timeout: 30000 }, () => {
      const { paths, strokeWidth } = trace(inked([...penStroke(outline, 1, true), ...penStroke(fold, 1, false)], change));
      expect(strokeWidth).toBeGreaterThan(0.75);
      expect(strokeWidth).toBeLessThan(1.6);
      expect(paths.map(kinds)).toEqual(["lllll", "l"]);
      expect(paths.map((path) => path.closed)).toEqual([true, false]);
      expect(compare(paths[0], outline).worst).toBeLessThan(0.08);
      expect(compare(paths[1], [...fold, fold[0]]).worst).toBeLessThan(0.1);
    });
  }

  it("follows lines straight across each other", { timeout: 30000 }, () => {
    const one: Polyline = [{ x: 40, y: 40 }, { x: 200, y: 140 }];
    const two: Polyline = [{ x: 60, y: 150 }, { x: 190, y: 45 }];
    const { paths } = trace(inked([...penStroke(one, 1, false), ...penStroke(two, 1, false)], {}));
    expect(paths.map(kinds)).toEqual(["l", "l"]);
    const rises = (path: TracedPath): boolean => {
      const { from, to } = path.pieces[0];
      return (to.x - from.x) * (to.y - from.y) < 0;
    };
    // A loose end stops up to half a stroke short: thinning cannot tell a square end from a round one.
    expect(compare(paths.find((path) => !rises(path))!, [...one, one[0]]).worst).toBeLessThan(0.6);
    expect(compare(paths.find(rises)!, [...two, two[0]]).worst).toBeLessThan(0.6);
  });

  it("brings lines that meet in a point to one point", { timeout: 30000 }, () => {
    const middle = { x: 130, y: 95 };
    const arms = [{ x: 130, y: 35 }, { x: 180, y: 130 }, { x: 75, y: 125 }];
    const { paths } = trace(inked(arms.flatMap((end) => penStroke([middle, end], 1, false)), {}));
    expect(paths).toHaveLength(3);
    const ends = paths.map((path) => [path.pieces[0].from, path.pieces.at(-1)!.to].sort((a, b) => Math.hypot(a.x - middle.x, a.y - middle.y) - Math.hypot(b.x - middle.x, b.y - middle.y))[0]);
    expect(ends[1]).toEqual(ends[0]);
    expect(ends[2]).toEqual(ends[0]);
    expect(Math.hypot(ends[0].x - middle.x, ends[0].y - middle.y)).toBeLessThan(0.25);
  });

  it("bridges a dashed line when asked to", { timeout: 30000 }, () => {
    const dashes = Array.from({ length: 20 }, (_v, i) => penStroke([{ x: 50 + i * 7, y: 80 }, { x: 54.5 + i * 7, y: 80 }], 1, false)).flat();
    expect(trace(inked(dashes, {})).paths).toHaveLength(20);
    const { paths } = trace(inked(dashes, {}), 4);
    expect(paths.map(kinds)).toEqual(["l"]);
  });
});
