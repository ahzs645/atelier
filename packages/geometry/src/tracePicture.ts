import { centreLines } from "./centreLines";
import { fitPath } from "./fitPath";
import type { FittedPath, PathPiece } from "./fitPath";
import { contourLoops, settleOnEdge } from "./raster";
import type { RgbaImage, ScalarImage } from "./raster";
import { cross, dist, dot, lerp, normalize, sub } from "./vec2";
import type { Vec2 } from "./vec2";

export interface TracedPath extends FittedPath {
  /** Goes round an opening rather than round the object. */
  hole: boolean;
  /** Cut off by the edge of the picture, which is part of its outline. */
  touchesBorder: boolean;
}

export interface TracedPicture {
  paths: TracedPath[];
  /** How many marks were left out for being small. */
  specks: number;
  /** How many further shapes were left out because there were too many. */
  leftOut: number;
}

export interface TraceOptions {
  /** The value the edge is drawn at, between 0 (background) and 1 (object). */
  level: number;
  /** Real length of one pixel. Everything below, and the result, is in real lengths. */
  unitsPerPixel: number;
  tolerance: number;
  /** Marks smaller than this across are ignored. */
  minSize: number;
  minLength?: number;
  /** At most this many shapes, largest first. Default 400. */
  maxPaths?: number;
}

/** A corner is drawn a little round by the lens and the softening; this many pixels of it are not held against a fit. */
const CORNER_BLUR_PIXELS = 1.6;

/**
 * The outlines of everything in a picture that is above the level, as clean pieces.
 * Given the picture itself as `edges`, each outline settles on the edge it shows.
 */
export function traceOutlines(
  field: ScalarImage,
  options: TraceOptions & { holes: boolean; edges?: RgbaImage; /** How soft `field` is, in pixels. */ blur?: number },
): TracedPicture {
  const { unitsPerPixel: unit, minSize } = options;
  const smallest = Math.PI * (minSize / unit / 2) ** 2;
  const all = contourLoops(field, options.level, 2);
  const large = all.filter((loop) => loop.area >= smallest);
  const wanted = large.filter((loop) => options.holes || !loop.hole).sort((a, b) => b.area - a.area);
  const limit = options.maxPaths ?? 400;
  const paths = wanted.slice(0, limit).flatMap((loop): TracedPath[] => {
    const points = options.edges && !loop.touchesBorder ? settleOnEdge(options.edges, loop.points, { reach: Math.max(5, (options.blur ?? 0) * 1.5 + 2) }) : loop.points;
    const fitted = fitPath(points.map((p) => ({ x: p.x * unit, y: p.y * unit })), true, {
      tolerance: options.tolerance,
      minLength: options.minLength,
      cornerBlur: CORNER_BLUR_PIXELS * unit,
    });
    return fitted ? [{ ...fitted, hole: loop.hole, touchesBorder: loop.touchesBorder }] : [];
  });
  return { paths, specks: all.length - large.length, leftOut: Math.max(0, wanted.length - limit) };
}

/** The direction a piece goes at one of its ends. */
function endDirection(piece: PathPiece, atStart: boolean): Vec2 {
  if (piece.kind === "line") return normalize(sub(piece.to, piece.from));
  if (piece.kind === "cubic") return normalize(atStart ? sub(piece.control1, piece.from) : sub(piece.to, piece.control2));
  const p = atStart ? piece.from : piece.to;
  const turn = cross(sub(piece.mid, piece.from), sub(piece.to, piece.mid)) >= 0 ? 1 : -1;
  const away = normalize(sub(p, piece.center));
  return { x: -away.y * turn, y: away.x * turn };
}

/** The same piece, stretched a little so that one end lands on `p`. */
function withEnd(piece: PathPiece, atStart: boolean, p: Vec2): PathPiece {
  const moved = { ...piece, ...(atStart ? { from: p } : { to: p }) };
  if (moved.kind === "cubic") {
    const old = atStart ? piece.from : piece.to;
    const shift = sub(p, old);
    if (atStart) moved.control1 = { x: moved.control1.x + shift.x, y: moved.control1.y + shift.y };
    else moved.control2 = { x: moved.control2.x + shift.x, y: moved.control2.y + shift.y };
  }
  if (moved.kind === "arc" && piece.kind === "arc") {
    const angle = (q: Vec2): number => Math.atan2(q.y - piece.center.y, q.x - piece.center.x);
    const turn = cross(sub(piece.mid, piece.from), sub(piece.to, piece.mid)) >= 0 ? 1 : -1;
    let sweep = (angle(moved.to) - angle(moved.from)) * turn;
    while (sweep <= 0) sweep += 2 * Math.PI;
    const middle = angle(moved.from) + (turn * sweep) / 2;
    moved.mid = { x: piece.center.x + piece.radius * Math.cos(middle), y: piece.center.y + piece.radius * Math.sin(middle) };
  }
  return moved;
}

/** Where a line from `from` along `direction` first meets a piece, near `near`. */
function meet(piece: PathPiece, from: Vec2, direction: Vec2, near: Vec2, within: number): Vec2 | null {
  const found: Vec2[] = [];
  if (piece.kind === "arc") {
    const to = sub(from, piece.center);
    const b = dot(to, direction);
    const half = b * b - (dot(to, to) - piece.radius * piece.radius);
    if (half >= 0) for (const s of [-1, 1]) found.push({ x: from.x + direction.x * (-b + s * Math.sqrt(half)), y: from.y + direction.y * (-b + s * Math.sqrt(half)) });
  } else {
    const points = piece.kind === "line" ? [piece.from, piece.to] : Array.from({ length: 33 }, (_v, i) => {
      const t = i / 32;
      return lerp(
        lerp(lerp(piece.from, piece.control1, t), lerp(piece.control1, piece.control2, t), t),
        lerp(lerp(piece.control1, piece.control2, t), lerp(piece.control2, piece.to, t), t),
        t,
      );
    });
    for (let i = 1; i < points.length; i += 1) {
      const along = sub(points[i], points[i - 1]);
      const determinant = cross(direction, along);
      if (Math.abs(determinant) < 1e-9) continue;
      const t = cross(sub(points[i - 1], from), direction) / determinant;
      const slack = within / Math.max(1e-9, Math.hypot(along.x, along.y));
      if (t < -(i === 1 ? slack : 0) || t > 1 + (i === points.length - 1 ? slack : 0)) continue;
      found.push(lerp(points[i - 1], points[i], Math.max(0, Math.min(1, t))));
    }
  }
  const nearest = found.reduce<Vec2 | null>((best, p) => (!best || dist(p, near) < dist(best, near) ? p : best), null);
  return nearest && dist(nearest, near) <= within ? nearest : null;
}

/** The middles of the drawn lines in a picture, as clean pieces that meet where the strokes do. */
export function traceStrokes(field: ScalarImage, options: TraceOptions & { joinGap?: number }): TracedPicture & { strokeWidth: number } {
  const { unitsPerPixel: unit, minSize } = options;
  const found = centreLines(field, options.level, { joinGap: (options.joinGap ?? 0) / unit });
  const sizeOf = (points: readonly Vec2[]): number => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of points) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
    return Math.hypot(maxX - minX, maxY - minY) * unit;
  };
  const sized = found.lines.map((line, index) => ({ line, index, size: sizeOf(line.points) }));
  const large = sized.filter((entry) => entry.size >= minSize).sort((a, b) => b.size - a.size);
  const limit = options.maxPaths ?? 400;
  const kept = large.slice(0, limit).flatMap(({ line, index }) => {
    const fitted = fitPath(line.points.map((p) => ({ x: p.x * unit, y: p.y * unit })), line.closed, {
      tolerance: options.tolerance,
      minLength: options.minLength,
      // Thinning cuts a corner by about half a stroke.
      cornerBlur: (CORNER_BLUR_PIXELS + found.strokeWidth * 0.6) * unit,
    });
    const path: TracedPath | null = fitted && { ...fitted, hole: false, touchesBorder: false };
    return path && (path.circle || path.pieces.length > 0) ? [{ path, line, index }] : [];
  });

  // Bring the ends that share a junction to one place, on the line that runs through if there is one.
  found.nodes.forEach((node, id) => {
    const at = { x: node.at.x * unit, y: node.at.y * unit };
    const reach = Math.max(options.tolerance * 3, found.strokeWidth * 2 * unit);
    const through = kept.filter(({ index }) => node.through.includes(index)).flatMap(({ path }) => path.pieces);
    const ends = kept.flatMap(({ path, line }) => [
      ...(line.startNode === id ? [{ path, atStart: true }] : []),
      ...(line.endNode === id ? [{ path, atStart: false }] : []),
    ]).map((end) => {
      const piece = end.atStart ? end.path.pieces[0] : end.path.pieces[end.path.pieces.length - 1];
      return { ...end, p: end.atStart ? piece.from : piece.to, along: endDirection(piece, end.atStart) };
    });
    if (ends.length === 0) return;
    let shared: Vec2 | null = null;
    if (through.length === 0) {
      // The place closest to all the lines carried on: least squares of the distances off them.
      let xx = 0;
      let xy = 0;
      let yy = 0;
      let x = 0;
      let y = 0;
      for (const { p, along } of ends) {
        const nx = -along.y;
        const ny = along.x;
        const off = nx * p.x + ny * p.y;
        xx += nx * nx;
        xy += nx * ny;
        yy += ny * ny;
        x += nx * off;
        y += ny * off;
      }
      const determinant = xx * yy - xy * xy;
      const solved = determinant > 0.02 ? { x: (x * yy - y * xy) / determinant, y: (y * xx - x * xy) / determinant } : null;
      shared = solved && dist(solved, at) <= reach ? solved : at;
    }
    for (const { path, atStart, p, along } of ends) {
      const target = shared ?? through.reduce<Vec2 | null>((best, piece) => {
        const spot = meet(piece, p, along, at, reach);
        return spot && (!best || dist(spot, at) < dist(best, at)) ? spot : best;
      }, null) ?? at;
      const k = atStart ? 0 : path.pieces.length - 1;
      path.pieces[k] = withEnd(path.pieces[k], atStart, target);
    }
  });
  const paths = kept.map(({ path }) => {
    const first = path.pieces[0];
    const last = path.pieces[path.pieces.length - 1];
    return first && dist(first.from, last.to) < 1e-9 && path.pieces.length > 1 ? { ...path, closed: true } : path;
  });
  return {
    paths,
    specks: sized.length - large.length,
    leftOut: Math.max(0, large.length - limit),
    strokeWidth: found.strokeWidth * unit,
  };
}
