import type { ScalarImage } from "./raster";
import { dist, dot, lerp, normalize, sub } from "./vec2";
import type { Polyline, Vec2 } from "./vec2";

/** One drawn line, followed along its middle. */
export interface CentreLine {
  points: Polyline;
  /** Comes back to where it began. */
  closed: boolean;
  /** The junction each end stops at, or null for a loose end or a loop. */
  startNode: number | null;
  endNode: number | null;
}

export interface CentreLines {
  lines: CentreLine[];
  /** Where lines meet. A line that runs straight on through a junction does not end there. */
  nodes: Array<{ at: Vec2; /** Lines that run through it, by index. */ through: number[] }>;
  /** The usual width of a stroke, in pixels. */
  strokeWidth: number;
}

/**
 * Wear a shape down to lines one pixel wide, from both sides alike (Zhang and Suen).
 * `mask` holds 1 inside; it is changed in place. Only the pixels at the rim are
 * looked at on each pass, so a large picture with thin lines is quick.
 */
export function thinMask(mask: Uint8Array, width: number, height: number): void {
  // Nothing may touch the border: it has no neighbours to ask.
  for (let x = 0; x < width; x += 1) mask[x] = mask[(height - 1) * width + x] = 0;
  for (let y = 0; y < height; y += 1) mask[y * width] = mask[y * width + width - 1] = 0;
  const around = [-width, -width + 1, 1, width + 1, width, width - 1, -1, -width - 1];
  let rim: number[] = [];
  for (let i = 0; i < mask.length; i += 1) {
    if (mask[i] && around.some((step) => !mask[i + step])) rim.push(i);
  }
  const queued = new Uint8Array(mask.length);
  while (rim.length > 0) {
    let changed = false;
    const next: number[] = [];
    for (const half of [0, 1]) {
      const gone: number[] = [];
      for (const i of rim) {
        if (!mask[i]) continue;
        const n = mask[i - width];
        const ne = mask[i - width + 1];
        const e = mask[i + 1];
        const se = mask[i + width + 1];
        const s = mask[i + width];
        const sw = mask[i + width - 1];
        const w = mask[i - 1];
        const nw = mask[i - width - 1];
        const count = n + ne + e + se + s + sw + w + nw;
        if (count < 2 || count > 6) continue;
        const rises = (n < ne ? 1 : 0) + (ne < e ? 1 : 0) + (e < se ? 1 : 0) + (se < s ? 1 : 0)
          + (s < sw ? 1 : 0) + (sw < w ? 1 : 0) + (w < nw ? 1 : 0) + (nw < n ? 1 : 0);
        if (rises !== 1) continue;
        if (half === 0 ? n * e * s || e * s * w : n * e * w || n * s * w) continue;
        gone.push(i);
      }
      for (const i of gone) {
        mask[i] = 0;
        changed = true;
        for (const step of around) {
          if (mask[i + step] && !queued[i + step]) {
            queued[i + step] = 1;
            next.push(i + step);
          }
        }
      }
    }
    if (!changed) break;
    // A rim pixel that stayed may go once its neighbours have.
    for (const i of rim) if (mask[i] && !queued[i]) { queued[i] = 1; next.push(i); }
    for (const i of next) queued[i] = 0;
    rim = next.filter((i) => mask[i]);
  }
}

type Edge = { path: number[]; a: number; b: number; gone: boolean };

/** Neighbours along a thinned line. A diagonal step counts only when there is no way round by the side. */
function neighboursOf(mask: Uint8Array, width: number, i: number): number[] {
  const out: number[] = [];
  const n = mask[i - width];
  const e = mask[i + 1];
  const s = mask[i + width];
  const w = mask[i - 1];
  if (n) out.push(i - width);
  if (e) out.push(i + 1);
  if (s) out.push(i + width);
  if (w) out.push(i - 1);
  if (mask[i - width + 1] && !n && !e) out.push(i - width + 1);
  if (mask[i + width + 1] && !s && !e) out.push(i + width + 1);
  if (mask[i + width - 1] && !s && !w) out.push(i + width - 1);
  if (mask[i - width - 1] && !n && !w) out.push(i - width - 1);
  return out;
}

/**
 * Follow the middle of every dark stroke in a picture where strokes are near 1 and
 * the paper near 0. A stroke gives one line, not its two edges; lines that cross or
 * branch are followed straight on; whiskers shorter than a stroke is wide are dropped.
 * `joinGap` (pixels) also bridges breaks in a line that carries on the other side.
 */
export function centreLines(
  image: ScalarImage,
  level: number,
  options: { minLength?: number; joinGap?: number } = {},
): CentreLines {
  const { width, height, data } = image;
  const mask = new Uint8Array(width * height);
  let covered = 0;
  for (let i = 0; i < mask.length; i += 1) {
    if (data[i] > level) {
      mask[i] = 1;
      covered += 1;
    }
  }
  thinMask(mask, width, height);
  let left = 0;
  for (let i = 0; i < mask.length; i += 1) left += mask[i];
  const strokeWidth = left > 0 ? Math.max(1, covered / left) : 1;
  const place = (i: number): Vec2 => ({ x: (i % width) + 0.5, y: Math.floor(i / width) + 0.5 });

  // Pixels where more than two lines meet; those side by side are one junction.
  const nodeOf = new Int32Array(mask.length).fill(-1);
  const nodePixels: number[][] = [];
  const isNode = (i: number): boolean => neighboursOf(mask, width, i).length > 2;
  for (let i = 0; i < mask.length; i += 1) {
    if (!mask[i] || nodeOf[i] >= 0 || !isNode(i)) continue;
    const id = nodePixels.length;
    const cluster = [i];
    nodeOf[i] = id;
    for (let k = 0; k < cluster.length; k += 1) {
      for (const j of neighboursOf(mask, width, cluster[k])) {
        if (nodeOf[j] < 0 && isNode(j)) {
          nodeOf[j] = id;
          cluster.push(j);
        }
      }
    }
    nodePixels.push(cluster);
  }

  const edges: Edge[] = [];
  const used = new Uint8Array(mask.length);
  const follow = (from: number, first: number): Edge => {
    const path = [from, first];
    let previous = from;
    let at = first;
    while (nodeOf[at] < 0) {
      used[at] = 1;
      const next = neighboursOf(mask, width, at).find((j) => j !== previous && !(nodeOf[j] < 0 && used[j] && j !== from));
      if (next === undefined || next === from && path.length < 4) break;
      path.push(next);
      previous = at;
      at = next;
      if (at === from) break;
    }
    return { path, a: nodeOf[from], b: nodeOf[at], gone: false };
  };
  nodePixels.forEach((cluster) => {
    for (const i of cluster) {
      for (const j of neighboursOf(mask, width, i)) {
        if (nodeOf[j] === nodeOf[i] || used[j]) continue;
        if (nodeOf[j] >= 0) {
          if (nodeOf[j] > nodeOf[i]) edges.push({ path: [i, j], a: nodeOf[i], b: nodeOf[j], gone: false });
        } else {
          edges.push(follow(i, j));
        }
      }
    }
  });
  const loops: number[][] = [];
  for (const wantEnds of [true, false]) {
    for (let i = 0; i < mask.length; i += 1) {
      if (!mask[i] || used[i] || nodeOf[i] >= 0) continue;
      const near = neighboursOf(mask, width, i);
      if (wantEnds && near.length !== 1) continue;
      used[i] = 1;
      if (near.length === 0) continue;
      const edge = follow(i, near[0]);
      if (edge.path[edge.path.length - 1] === i || (!wantEnds && near.length === 2)) loops.push(edge.path);
      else edges.push(edge);
    }
  }

  // Whiskers and the short bridges thinning leaves where strokes cross.
  const parent = nodePixels.map((_v, i) => i);
  const rootOf = (i: number): number => {
    let at = i;
    while (parent[at] !== at) at = parent[at];
    return at;
  };
  const short = Math.max(3, strokeWidth * 1.2);
  for (const edge of edges) {
    if (edge.path.length - 1 > short) continue;
    if (edge.a >= 0 && edge.b >= 0) {
      if (rootOf(edge.a) !== rootOf(edge.b)) parent[rootOf(edge.a)] = rootOf(edge.b);
      edge.gone = true;
    } else if (edge.a >= 0 || edge.b >= 0) {
      edge.gone = true;
    }
  }
  const members = new Map<number, Vec2[]>();
  nodePixels.forEach((cluster, id) => {
    const root = rootOf(id);
    members.set(root, [...(members.get(root) ?? []), ...cluster.map(place)]);
  });
  const centreOf = new Map([...members].map(([root, points]) => [root, {
    x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
    y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
  }]));

  // Every remaining run, as a chain of places with what it ends in.
  type Chain = { points: Polyline; a: number; b: number; closed: boolean; through: Set<number> };
  let chains: Chain[] = edges.filter((edge) => !edge.gone).map((edge) => ({
    points: edge.path.map(place),
    a: edge.a >= 0 ? rootOf(edge.a) : -1,
    b: edge.b >= 0 ? rootOf(edge.b) : -1,
    closed: false,
    through: new Set<number>(),
  }));
  for (const path of loops) {
    const closed = path[0] === path[path.length - 1] || dist(place(path[0]), place(path[path.length - 1])) < 2;
    chains.push({ points: (path[0] === path[path.length - 1] ? path.slice(0, -1) : path).map(place), a: -1, b: -1, closed, through: new Set() });
  }

  const reversed = (chain: Chain): Chain => ({ ...chain, points: [...chain.points].reverse(), a: chain.b, b: chain.a });
  /** Which way a chain leaves its start, judged past the part the junction bends. */
  const leaving = (chain: Chain): Vec2 => {
    const skip = Math.min(chain.points.length - 1, Math.ceil(strokeWidth * 0.8));
    const reach = Math.min(chain.points.length - 1, skip + Math.max(6, Math.ceil(strokeWidth * 3)));
    return normalize(sub(chain.points[reach], chain.points[skip === reach ? 0 : skip]));
  };
  const link = (into: Chain, from: Chain): void => {
    // `into` ends where `from` starts.
    into.points = [...into.points, ...from.points];
    into.b = from.b;
    for (const node of from.through) into.through.add(node);
  };

  // At each junction, let the pair of lines that runs straightest through carry on.
  for (const node of centreOf.keys()) {
    for (;;) {
      const ends = chains.flatMap((chain) => (chain.closed ? [] : [
        ...(chain.a === node ? [{ chain, atStart: true, away: leaving(chain) }] : []),
        ...(chain.b === node ? [{ chain, atStart: false, away: leaving(reversed(chain)) }] : []),
      ]));
      let best: { one: (typeof ends)[number]; two: (typeof ends)[number]; bend: number } | null = null;
      for (let i = 0; i < ends.length; i += 1) {
        for (let j = i + 1; j < ends.length; j += 1) {
          const bend = Math.PI - Math.acos(Math.max(-1, Math.min(1, dot(ends[i].away, ends[j].away))));
          // Two ends alone always belong together; a whisker made it look like a junction.
          if ((ends.length === 2 || bend < 0.6) && (!best || bend < best.bend)) best = { one: ends[i], two: ends[j], bend };
        }
      }
      if (!best) break;
      const { one, two } = best;
      const isLast = ends.length === 2;
      if (one.chain === two.chain) {
        one.chain.closed = true;
        if (!isLast) one.chain.through.add(node);
        one.chain.a = -1;
        one.chain.b = -1;
        continue;
      }
      const first = one.atStart ? reversed(one.chain) : one.chain;
      const second = two.atStart ? two.chain : reversed(two.chain);
      const joined: Chain = { ...first, through: new Set(first.through) };
      link(joined, second);
      if (!isLast) joined.through.add(node);
      chains = [...chains.filter((chain) => chain !== one.chain && chain !== two.chain), joined];
    }
  }

  // Bridge breaks: two loose ends that face each other.
  const joinGap = options.joinGap ?? 0;
  while (joinGap > 0) {
    const loose = chains.flatMap((chain) => (chain.closed ? [] : [
      ...(chain.a < 0 ? [{ chain, turned: reversed(chain) }] : []),
      ...(chain.b < 0 ? [{ chain, turned: chain }] : []),
    ])).map((end) => {
      const away = leaving(reversed(end.turned));
      return { ...end, at: end.turned.points[end.turned.points.length - 1], out: { x: -away.x, y: -away.y } };
    });
    let best: { one: (typeof loose)[number]; two: (typeof loose)[number]; gap: number } | null = null;
    for (let i = 0; i < loose.length; i += 1) {
      for (let j = i + 1; j < loose.length; j += 1) {
        const one = loose[i];
        const two = loose[j];
        const gap = dist(one.at, two.at);
        if (gap > joinGap + strokeWidth || (best && gap >= best.gap)) continue;
        if (one.chain === two.chain && one.chain.points.length < gap * 3) continue;
        const across = normalize(sub(two.at, one.at));
        if (gap < strokeWidth * 1.5 || (dot(one.out, across) > 0.75 && dot(two.out, across) < -0.75)) best = { one, two, gap };
      }
    }
    if (!best) break;
    const { one, two } = best;
    if (one.chain === two.chain) {
      one.chain.closed = true;
      continue;
    }
    const joined: Chain = { ...one.turned, through: new Set(one.chain.through) };
    link(joined, reversed(two.turned));
    chains = [...chains.filter((chain) => chain !== one.chain && chain !== two.chain), joined];
  }

  const minLength = options.minLength ?? 0;
  const lengthOf = (points: Polyline): number => {
    let sum = 0;
    for (let i = 1; i < points.length; i += 1) sum += dist(points[i - 1], points[i]);
    return sum;
  };
  chains = chains.filter((chain) => chain.points.length > 3 && lengthOf(chain.points) >= minLength);

  const roots = [...centreOf.keys()];
  const lines = chains.map((chain): CentreLine => ({
    points: withFullEnds(image, level, chain, strokeWidth, centred(image, level, chain, strokeWidth, roots.map((root) => centreOf.get(root)!))),
    closed: chain.closed,
    startNode: chain.a >= 0 ? roots.indexOf(chain.a) : null,
    endNode: chain.b >= 0 ? roots.indexOf(chain.b) : null,
  }));
  return {
    lines,
    nodes: roots.map((root) => ({
      at: centreOf.get(root)!,
      through: chains.flatMap((chain, index) => (chain.through.has(root) ? [index] : [])),
    })),
    strokeWidth,
  };
}

/** The picture at a place between pixels. */
function sampler(image: ScalarImage): (p: Vec2) => number {
  const { width, height, data } = image;
  return (p) => {
    const x = Math.max(0, Math.min(width - 1.001, p.x - 0.5));
    const y = Math.max(0, Math.min(height - 1.001, p.y - 0.5));
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const at = iy * width + ix;
    return (data[at] * (1 - fx) + data[at + 1] * fx) * (1 - fy) + (data[at + width] * (1 - fx) + data[at + width + 1] * fx) * fy;
  };
}

/** Thinning eats into a loose end. Carry it on to where a pen would have been put down. */
function withFullEnds(
  image: ScalarImage,
  level: number,
  chain: { points: Polyline; a: number; b: number; closed: boolean },
  strokeWidth: number,
  points: Polyline,
): Polyline {
  if (chain.closed || points.length < 4) return points;
  const sample = sampler(image);
  const extra = (end: Vec2, inner: Vec2): Polyline => {
    const along = normalize(sub(end, inner));
    let inked = 0;
    while (inked < strokeWidth * 3 && sample({ x: end.x + along.x * inked, y: end.y + along.y * inked }) > level) inked += 0.25;
    const reach = inked - strokeWidth / 2;
    return reach > 0.5 ? [{ x: end.x + along.x * reach, y: end.y + along.y * reach }] : [];
  };
  const back = Math.min(points.length - 1, Math.max(4, Math.ceil(strokeWidth)));
  return [
    ...(chain.a < 0 ? extra(points[0], points[back]) : []),
    ...points,
    ...(chain.b < 0 ? extra(points[points.length - 1], points[points.length - 1 - back]) : []),
  ];
}

/** Move each place onto the middle of the stroke, weighing the darkness across it. */
function centred(
  image: ScalarImage,
  level: number,
  chain: { points: Polyline; closed: boolean },
  strokeWidth: number,
  nodes: readonly Vec2[],
): Polyline {
  const sample = sampler(image);
  const count = chain.points.length;
  const reach = strokeWidth * 0.5 + 2.5;
  const clear = strokeWidth * 1.1 + 1;
  const near = nodes.filter((node) => chain.points.some((p) => dist(p, node) < clear * 2));
  let points = chain.points;
  for (let pass = 0; pass < 2; pass += 1) {
    const window = pass === 0 ? Math.max(3, Math.ceil(strokeWidth * 0.8)) : 3;
    const moved: Array<Vec2 | null> = points.map((p, i) => {
      // Strokes run into one another here, so the middle of the ink is not the line's.
      if (near.some((node) => dist(node, p) < clear)) return null;
      const before = chain.closed ? points[(i - window + count) % count] : points[Math.max(0, i - window)];
      const after = chain.closed ? points[(i + window) % count] : points[Math.min(count - 1, i + window)];
      const along = normalize(sub(after, before));
      const across = { x: -along.y, y: along.x };
      let weight = 0;
      let sum = 0;
      for (const side of [-1, 1]) {
        for (let k = side < 0 ? 0 : 0.5; k <= reach; k += 0.5) {
          const value = sample({ x: p.x + across.x * k * side, y: p.y + across.y * k * side });
          // Stop at the paper, so that a neighbouring stroke does not pull.
          if (value < level * 0.25) break;
          weight += value;
          sum += value * k * side;
        }
      }
      if (!(weight > 0)) return p;
      const shift = Math.max(-reach, Math.min(reach, sum / weight));
      return { x: p.x + across.x * shift, y: p.y + across.y * shift };
    });
    if (moved.filter(Boolean).length < 4) return points;
    points = bridge(moved, chain.points, chain.closed);
  }
  return points;
}

/** Fill the places a junction hid with a straight run between those either side of it. */
function bridge(moved: Array<Vec2 | null>, original: Polyline, closed: boolean): Polyline {
  const count = moved.length;
  const known = moved.flatMap((p, i) => (p ? [i] : []));
  return moved.map((p, i) => {
    if (p) return p;
    let after = known.find((k) => k > i);
    let before = [...known].reverse().find((k) => k < i);
    if (closed) {
      after ??= known[0] + count;
      before ??= known[known.length - 1] - count;
    }
    if (after === undefined || before === undefined) {
      // At an end, carry on the way the line was going.
      const from = before ?? after!;
      const inner = known[before === undefined ? Math.min(known.length - 1, 5) : Math.max(0, known.length - 6)];
      const a = moved[from]!;
      const b = moved[inner]!;
      const along = normalize(sub(a, b));
      if (along.x === 0 && along.y === 0) return original[i];
      const reach = Math.max(0, dot(sub(original[i], a), along));
      return { x: a.x + along.x * reach, y: a.y + along.y * reach };
    }
    return lerp(moved[(before + count) % count]!, moved[after % count]!, (i - before) / (after - before));
  });
}
